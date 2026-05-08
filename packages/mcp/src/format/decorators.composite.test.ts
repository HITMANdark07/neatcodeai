/**
 * Composite-decorator unfolding tests. The scenario: a class is decorated
 * with `@Auth()`, where `Auth` is `function Auth() { return applyDecorators(
 * UseGuards(JwtGuard, OrgGuard), ApiBearerAuth() ); }`. We expect
 * effectiveDecorators to surface JwtGuard + OrgGuard with a `via: "Auth"`
 * tag.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, TypeScriptAdapter, indexRepo } from '@neatcodeai/core';
import { effectiveDecorators } from './decorators.js';

describe('effectiveDecorators (composite unfolding)', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neatcode-comp-'));
    db = new Database(':memory:');
  });
  afterEach(async () => {
    db.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function seed(files: Record<string, string>): Promise<void> {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(tmpDir, rel);
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content);
    }
    await indexRepo({ repoRoot: tmpDir, db, adapter });
  }

  it('unfolds a function-form composite factory at class scope', async () => {
    await seed({
      'src/auth/guards.ts': `export class JwtAuthGuard {} export class OrgGuard {}`,
      'src/auth/auth.decorator.ts': `import { applyDecorators, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, OrgGuard } from './guards';
export function Auth() {
  return applyDecorators(UseGuards(JwtAuthGuard, OrgGuard));
}`,
      'src/users/users.controller.ts': `import { Auth } from '../auth/auth.decorator';
@Auth()
export class UsersController {}`,
    });

    const cls = db
      .queryNodes({ kind: 'class' })
      .find((n) => n.name === 'UsersController')!;
    const result = effectiveDecorators(db, cls);

    const targets = result
      .filter((d) => d.decorator === 'UseGuards')
      .map((d) => ({ target: d.target, via: d.via, source: d.source }));
    expect(targets).toContainEqual({ target: 'JwtAuthGuard', via: 'Auth', source: 'class' });
    expect(targets).toContainEqual({ target: 'OrgGuard', via: 'Auth', source: 'class' });
  });

  it('unfolds an arrow-form composite factory at method scope', async () => {
    await seed({
      'src/auth/guards.ts': `export class AdminGuard {}`,
      'src/auth/admin.decorator.ts': `import { applyDecorators, UseGuards } from '@nestjs/common';
import { AdminGuard } from './guards';
export const RequireAdmin = () => applyDecorators(UseGuards(AdminGuard));`,
      'src/users/users.controller.ts': `import { RequireAdmin } from '../auth/admin.decorator';
export class UsersController {
  @RequireAdmin()
  ban(id: string) {}
}`,
    });

    const method = db
      .queryNodes({ kind: 'method' })
      .find((n) => n.name === 'ban')!;
    const result = effectiveDecorators(db, method);
    const adminEntry = result.find(
      (d) => d.target === 'AdminGuard' && d.decorator === 'UseGuards',
    );
    expect(adminEntry).toBeDefined();
    expect(adminEntry!.via).toBe('RequireAdmin');
    expect(adminEntry!.source).toBe('method');
  });

  it('does not unfold non-factory functions', async () => {
    await seed({
      'src/util.ts': `export function add(a: number, b: number) { return a + b; }`,
      'src/x.ts': `import { add } from './util';
@add() export class X {}`,
    });
    const cls = db.queryNodes({ kind: 'class' }).find((n) => n.name === 'X')!;
    const result = effectiveDecorators(db, cls);
    // No UseGuards entries should appear because `add` isn't a factory
    expect(result.find((d) => d.decorator === 'UseGuards')).toBeUndefined();
  });

  it('captures complex object-literal args without truncation', async () => {
    await seed({
      'src/api-header.decorator.ts': `function applyDecorators(...args: any[]) { return (t: any) => t; }
function ApiHeader(_x: any) { return (t: any) => t; }
export function ApiOrgHeader() {
  return applyDecorators(
    ApiHeader({ name: 'X-Org-Id', required: true, description: 'Organization ID' }),
  );
}`,
    });
    const factory = db
      .queryNodes({ kind: 'function' })
      .find((n) => n.name === 'ApiOrgHeader')!;
    const extra = JSON.parse(factory.extra) as {
      composes?: Array<{ kind: string; args: string[] }>;
    };
    expect(extra.composes).toBeDefined();
    const apiHeader = extra.composes!.find((c) => c.kind === 'ApiHeader');
    expect(apiHeader).toBeDefined();
    // The full object literal must be present — no truncation mid-string.
    expect(apiHeader!.args[0]).toContain('X-Org-Id');
    expect(apiHeader!.args[0]).toContain('Organization ID');
    expect(apiHeader!.args[0]?.endsWith('}')).toBe(true);
  });

  it('flags composes_partial when conditional spreads are present', async () => {
    await seed({
      'src/auth/guards.ts': `export class JwtGuard {} export class AuthzGuard {}`,
      'src/auth/auth.decorator.ts': `import { JwtGuard, AuthzGuard } from './guards';
function applyDecorators(...args: any[]) { return (t: any) => t; }
function UseGuards(..._g: any[]) { return (t: any) => t; }
function Roles(..._r: string[]) { return (t: any) => t; }
export function Auth(...roles: string[]) {
  return applyDecorators(
    UseGuards(JwtGuard, AuthzGuard),
    ...(roles.length ? [Roles(...roles)] : []),
  );
}`,
    });
    const factory = db
      .queryNodes({ kind: 'function' })
      .find((n) => n.name === 'Auth')!;
    const extra = JSON.parse(factory.extra) as { composes_partial?: boolean };
    expect(extra.composes_partial).toBe(true);
  });

  it('captures factory metadata on the function node itself', async () => {
    await seed({
      'src/auth/guards.ts': `export class GuardA {} export class GuardB {}`,
      'src/auth/auth.decorator.ts': `import { applyDecorators, UseGuards } from '@nestjs/common';
import { GuardA, GuardB } from './guards';
export function Auth() {
  return applyDecorators(UseGuards(GuardA, GuardB));
}`,
    });

    const factory = db
      .queryNodes({ kind: 'function' })
      .find((n) => n.name === 'Auth')!;
    const extra = JSON.parse(factory.extra) as {
      is_decorator_factory?: boolean;
      composes?: Array<{ kind: string; args: string[] }>;
    };
    expect(extra.is_decorator_factory).toBe(true);
    expect(extra.composes).toEqual([
      { kind: 'UseGuards', args: ['GuardA', 'GuardB'] },
    ]);
  });
});
