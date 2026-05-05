import { describe, expect, it } from 'vitest';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from '../parser/typescript.js';
import { validate, validateRepo, validateDiff, nodeView } from './index.js';
import type { ActiveRule } from '../skills/types.js';

const decoratorRule: ActiveRule = {
  id: 'decorator-required:Controller->UseGuards',
  primitive: 'decorator-required',
  description: '@Controller classes need @UseGuards',
  when: { kind: 'class', decorators_include: ['Controller'] },
  must: { decorator: 'UseGuards' },
  scope: 'new',
};

const namingRule: ActiveRule = {
  id: 'naming-pattern:Controller->suffix:Controller',
  primitive: 'naming-pattern',
  description: 'classes with @Controller end in Controller',
  when: { kind: 'class', decorators_include: ['Controller'] },
  must: { name_suffix: 'Controller' },
  scope: 'new',
};

const folderRule: ActiveRule = {
  id: 'folder-naming:dto->.dto.ts',
  primitive: 'folder-naming-convention',
  description: 'files in dto/ end with .dto.ts',
  when: { folder: 'dto' },
  must: { file_suffix: '.dto.ts' },
  scope: 'new',
};

function seedClass(
  db: Database,
  filePath: string,
  className: string,
  decorators: string[],
): void {
  db.syncFile(
    filePath,
    [
      {
        kind: 'file',
        name: filePath.split('/').pop()!,
        qualified_name: filePath,
        file_path: filePath,
        line_start: 1,
        line_end: 30,
      },
      {
        kind: 'class',
        name: className,
        qualified_name: `${filePath}::${className}`,
        file_path: filePath,
        line_start: 5,
        line_end: 25,
        extra: { decorators },
      },
    ],
    [],
  );
}

describe('engine: decorator-required', () => {
  it('flags class with trigger decorator missing required decorator', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth.controller.ts', 'AuthController', ['Controller']);
    const { violations: v } = validateRepo(db, [decoratorRule]);
    expect(v).toHaveLength(1);
    expect(v[0]!.rule_id).toBe(decoratorRule.id);
    expect(v[0]!.location).toEqual({
      kind: 'node',
      qualified_name: 'src/auth.controller.ts::AuthController',
      file_path: 'src/auth.controller.ts',
      line: 5,
    });
    db.close();
  });

  it('passes when required decorator is present', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth.controller.ts', 'AuthController', ['Controller', 'UseGuards']);
    expect(validateRepo(db, [decoratorRule]).violations).toEqual([]);
    db.close();
  });

  it('skips classes that do not match `when`', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/foo.ts', 'FooService', ['Injectable']);
    expect(validateRepo(db, [decoratorRule]).violations).toEqual([]);
    db.close();
  });
});

describe('engine: naming-pattern', () => {
  it('flags @Controller class whose name lacks the suffix', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth.handler.ts', 'AuthHandler', ['Controller']);
    const { violations: v } = validateRepo(db, [namingRule]);
    expect(v).toHaveLength(1);
    expect(v[0]!.message).toContain('AuthHandler');
  });

  it('passes when class name has the suffix', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth.controller.ts', 'AuthController', ['Controller']);
    expect(validateRepo(db, [namingRule]).violations).toEqual([]);
  });
});

describe('engine: folder-naming-convention', () => {
  it('flags files in target folder with wrong suffix', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth/dto/login.ts', 'LoginDto', []);
    const { violations: v } = validateRepo(db, [folderRule]);
    expect(v).toHaveLength(1);
    expect(v[0]!.location).toEqual({ kind: 'file', file_path: 'src/auth/dto/login.ts' });
  });

  it('passes when file in target folder has correct suffix', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth/dto/login.dto.ts', 'LoginDto', []);
    expect(validateRepo(db, [folderRule]).violations).toEqual([]);
  });

  it('skips files outside the folder', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth/login.ts', 'LoginThing', []);
    expect(validateRepo(db, [folderRule]).violations).toEqual([]);
  });

  it('matches by path segment, not substring', () => {
    const db = new Database(':memory:');
    // "audited" should NOT match folder=audit
    seedClass(db, 'src/audited/x.ts', 'X', []);
    expect(validateRepo(db, [folderRule]).violations).toEqual([]);
  });
});

describe('validateDiff: scope:new grandfathers existing offenders', () => {
  it('does not flag a pre-existing violation that persists in the diff', () => {
    const db = new Database(':memory:');
    // Pre-existing offender: AuthHandler with @Controller but wrong suffix.
    seedClass(db, 'src/auth.ts', 'AuthHandler', ['Controller']);

    const adapter = new TypeScriptAdapter();
    // The "diff" leaves the file unchanged in the relevant way: AuthHandler still violates.
    const sameContent = `import { Controller } from '@nestjs/common';
@Controller()
export class AuthHandler {}
`;
    const result = validateDiff(db, [namingRule], adapter, '/repo', [
      { path: 'src/auth.ts', content: sameContent },
    ]);
    expect(result.baseline_count).toBe(1);
    expect(result.post_diff_count).toBeGreaterThanOrEqual(1);
    // The pre-existing violation is grandfathered (scope:new), so 0 surfaced.
    expect(result.violations).toEqual([]);
    db.close();
  });

  it('flags a NEW violation introduced by the diff', () => {
    const db = new Database(':memory:');
    // Repo starts empty.
    const adapter = new TypeScriptAdapter();
    const newOffender = `import { Controller } from '@nestjs/common';
@Controller()
export class BookingHandler {}
`;
    const result = validateDiff(db, [namingRule], adapter, '/repo', [
      { path: 'src/booking.ts', content: newOffender },
    ]);
    expect(result.baseline_count).toBe(0);
    expect(result.violations.length).toBeGreaterThanOrEqual(1);
    expect(result.violations[0]!.rule_id).toBe(namingRule.id);
    db.close();
  });
});

describe('engine: path-glob scoping (folder-naming)', () => {
  const scopedRule: ActiveRule = {
    id: 'folder-naming:apps/api/services->.service.ts',
    primitive: 'folder-naming-convention',
    description: 'NestJS services',
    when: { folder: 'services', path_glob: 'apps/api/**' },
    must: { file_suffix: '.service.ts' },
    scope: 'new',
  };

  it('flags a violation inside the path glob', () => {
    const db = new Database(':memory:');
    seedClass(db, 'apps/api/v2/auth/services/login.ts', 'X', []);
    const r = validateRepo(db, [scopedRule]);
    expect(r.violations).toHaveLength(1);
    db.close();
  });

  it('does not flag the same folder name outside the glob', () => {
    const db = new Database(':memory:');
    seedClass(db, 'apps/web/services/login.ts', 'X', []);
    const r = validateRepo(db, [scopedRule]);
    expect(r.violations).toEqual([]);
    db.close();
  });

  it('passes when the file name matches the suffix', () => {
    const db = new Database(':memory:');
    seedClass(db, 'apps/api/v2/auth/services/login.service.ts', 'X', []);
    expect(validateRepo(db, [scopedRule]).violations).toEqual([]);
    db.close();
  });
});

describe('engine: multi-suffix file rules', () => {
  const multiRule: ActiveRule = {
    id: 'folder-naming:__tests__->[.test.ts|.test.tsx]',
    primitive: 'folder-naming-convention',
    description: 'Test files',
    when: { folder: '__tests__' },
    must: { file_suffix: ['.test.ts', '.test.tsx'] },
    scope: 'new',
  };

  it('passes if file matches any of the suffixes', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/__tests__/x.test.tsx', 'X', []);
    expect(validateRepo(db, [multiRule]).violations).toEqual([]);
    db.close();
  });

  it('flags if file matches none of the suffixes', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/__tests__/x.spec.ts', 'X', []);
    expect(validateRepo(db, [multiRule]).violations).toHaveLength(1);
    db.close();
  });
});

describe('engine: edge-forbidden', () => {
  const rule: ActiveRule = {
    id: 'edge-forbidden:Controller-calls->Repository',
    primitive: 'edge-forbidden',
    description: 'Controllers must not call repositories directly',
    when: { kind: 'class', decorators_include: ['Controller'] },
    must: {
      edge_kind_forbidden: 'calls',
      target_kind: 'class',
      target_decorators_include: ['Repository'],
    },
    scope: 'all',
  };

  function seedTwoClassesWithEdge(
    db: Database,
    sourceClass: { name: string; decorators: string[] },
    targetClass: { name: string; decorators: string[] },
    edgeKind: string,
  ): void {
    const sourceFile = `src/${sourceClass.name.toLowerCase()}.ts`;
    const targetFile = `src/${targetClass.name.toLowerCase()}.ts`;
    db.syncFile(sourceFile, [
      { kind: 'file', name: sourceFile.split('/').pop()!, qualified_name: sourceFile,
        file_path: sourceFile, line_start: 1, line_end: 5 },
      { kind: 'class', name: sourceClass.name, qualified_name: `${sourceFile}::${sourceClass.name}`,
        file_path: sourceFile, line_start: 2, line_end: 4, extra: { decorators: sourceClass.decorators } },
    ], []);
    db.syncFile(targetFile, [
      { kind: 'file', name: targetFile.split('/').pop()!, qualified_name: targetFile,
        file_path: targetFile, line_start: 1, line_end: 5 },
      { kind: 'class', name: targetClass.name, qualified_name: `${targetFile}::${targetClass.name}`,
        file_path: targetFile, line_start: 2, line_end: 4, extra: { decorators: targetClass.decorators } },
    ], []);
    // Add the edge in a separate sync so syncFile doesn't truncate prior nodes.
    db.syncFile(`src/${sourceClass.name.toLowerCase()}-edge.ts`, [
      { kind: 'file', name: 'edge', qualified_name: `src/${sourceClass.name.toLowerCase()}-edge.ts`, file_path: `src/${sourceClass.name.toLowerCase()}-edge.ts` },
    ], [
      { kind: edgeKind as never,
        source_qualified: `${sourceFile}::${sourceClass.name}`,
        target_qualified: `${targetFile}::${targetClass.name}`,
        file_path: sourceFile, line: 3 },
    ]);
  }

  it('flags an edge from a matching source to a matching target', () => {
    const db = new Database(':memory:');
    seedTwoClassesWithEdge(db,
      { name: 'AuthController', decorators: ['Controller'] },
      { name: 'AuthRepository', decorators: ['Repository'] },
      'calls');
    const r = validateRepo(db, [rule]);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]!.location).toMatchObject({
      kind: 'node',
      qualified_name: 'src/authcontroller.ts::AuthController',
    });
    db.close();
  });

  it('passes when the source does not match (not a Controller)', () => {
    const db = new Database(':memory:');
    seedTwoClassesWithEdge(db,
      { name: 'AuthService', decorators: ['Injectable'] },
      { name: 'AuthRepository', decorators: ['Repository'] },
      'calls');
    expect(validateRepo(db, [rule]).violations).toEqual([]);
    db.close();
  });

  it('passes when the target does not match (not a Repository)', () => {
    const db = new Database(':memory:');
    seedTwoClassesWithEdge(db,
      { name: 'AuthController', decorators: ['Controller'] },
      { name: 'AuthService', decorators: ['Injectable'] },
      'calls');
    expect(validateRepo(db, [rule]).violations).toEqual([]);
    db.close();
  });

  it('passes when the edge kind does not match (extends instead of calls)', () => {
    const db = new Database(':memory:');
    seedTwoClassesWithEdge(db,
      { name: 'AuthController', decorators: ['Controller'] },
      { name: 'AuthRepository', decorators: ['Repository'] },
      'extends');
    expect(validateRepo(db, [rule]).violations).toEqual([]);
    db.close();
  });

  it('omitting target_decorators_include matches any target', () => {
    const looseRule: ActiveRule = {
      ...rule,
      must: { edge_kind_forbidden: 'calls', target_kind: 'class' },
    };
    const db = new Database(':memory:');
    seedTwoClassesWithEdge(db,
      { name: 'AuthController', decorators: ['Controller'] },
      { name: 'WhateverThing', decorators: [] },
      'calls');
    expect(validateRepo(db, [looseRule]).violations).toHaveLength(1);
    db.close();
  });
});

describe('engine: import-forbidden (edge-walking primitive)', () => {
  const rule: ActiveRule = {
    id: 'import-forbidden:apps/api/**->packages/internal/**',
    primitive: 'import-forbidden',
    description: 'API code must not import from packages/internal',
    when: { source_glob: 'apps/api/**' },
    must: { target_glob_forbidden: 'packages/internal/**' },
    scope: 'all',
  };

  function seedFileWithImport(db: Database, sourcePath: string, target: string): void {
    db.syncFile(sourcePath, [
      { kind: 'file', name: sourcePath.split('/').pop()!, qualified_name: sourcePath,
        file_path: sourcePath, line_start: 1, line_end: 5 },
    ], [
      { kind: 'imports', source_qualified: sourcePath, target_qualified: target,
        file_path: sourcePath, line: 1 },
    ]);
  }

  it('flags an import whose source matches AND target matches', () => {
    const db = new Database(':memory:');
    seedFileWithImport(db, 'apps/api/src/foo.ts', 'packages/internal/secret.ts');
    const r = validateRepo(db, [rule]);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]!.location).toMatchObject({
      kind: 'node',
      qualified_name: 'apps/api/src/foo.ts',
    });
    db.close();
  });

  it('passes import where source does not match the source_glob', () => {
    const db = new Database(':memory:');
    seedFileWithImport(db, 'apps/web/src/foo.ts', 'packages/internal/secret.ts');
    expect(validateRepo(db, [rule]).violations).toEqual([]);
    db.close();
  });

  it('passes import where target does not match the target_glob_forbidden', () => {
    const db = new Database(':memory:');
    seedFileWithImport(db, 'apps/api/src/foo.ts', 'packages/public/util.ts');
    expect(validateRepo(db, [rule]).violations).toEqual([]);
    db.close();
  });

  it('handles bare-package targets (e.g. node_modules import specifier)', () => {
    const pkgRule: ActiveRule = {
      id: 'import-forbidden:apps/api/**->@nestjs/throttler',
      primitive: 'import-forbidden',
      description: 'd',
      when: { source_glob: 'apps/api/**' },
      must: { target_glob_forbidden: '@nestjs/throttler' },
      scope: 'all',
    };
    const db = new Database(':memory:');
    seedFileWithImport(db, 'apps/api/src/foo.ts', '@nestjs/throttler');
    expect(validateRepo(db, [pkgRule]).violations).toHaveLength(1);
    db.close();
  });

  it('source_glob "**" matches every source file', () => {
    const allRule: ActiveRule = {
      ...rule,
      when: { source_glob: '**' },
    };
    const db = new Database(':memory:');
    seedFileWithImport(db, 'apps/web/src/foo.ts', 'packages/internal/secret.ts');
    expect(validateRepo(db, [allRule]).violations).toHaveLength(1);
    db.close();
  });
});

describe('engine: annotation-forbidden', () => {
  const rule: ActiveRule = {
    id: 'annotation-forbidden:Controller>>!Deprecated',
    primitive: 'annotation-forbidden',
    description: 'Controllers must not be Deprecated',
    when: { kind: 'class', decorators_include: ['Controller'] },
    must: { annotation_absent: 'Deprecated' },
    scope: 'all',
  };

  it('flags @Controller class that also carries @Deprecated', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/old.controller.ts', 'OldController', ['Controller', 'Deprecated']);
    const r = validateRepo(db, [rule]);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]!.message).toContain('Deprecated');
    db.close();
  });

  it('passes @Controller class without the forbidden decorator', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth.controller.ts', 'AuthController', ['Controller']);
    expect(validateRepo(db, [rule]).violations).toEqual([]);
    db.close();
  });

  it('skips classes that do not match `when` (no @Controller)', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/foo.ts', 'FooService', ['Injectable', 'Deprecated']);
    expect(validateRepo(db, [rule]).violations).toEqual([]);
    db.close();
  });

  it('fires on nest_module classes too (kind:class permissive match)', () => {
    const db = new Database(':memory:');
    db.syncFile('a.ts', [
      { kind: 'file', name: 'a.ts', qualified_name: 'a.ts', file_path: 'a.ts' },
      { kind: 'nest_module', name: 'A', qualified_name: 'a.ts::A',
        file_path: 'a.ts', extra: { decorators: ['Controller', 'Deprecated'] } },
    ], []);
    expect(validateRepo(db, [rule]).violations).toHaveLength(1);
    db.close();
  });
});

describe('engine: rule.when.kind="class" matches nest_module nodes (S19 regression)', () => {
  it('naming-pattern with kind:class fires on @Module class (kind nest_module)', () => {
    const db = new Database(':memory:');
    db.syncFile('apps/api/src/baz/baz.module.ts', [
      { kind: 'file', name: 'baz.module.ts', qualified_name: 'apps/api/src/baz/baz.module.ts',
        file_path: 'apps/api/src/baz/baz.module.ts', line_start: 1, line_end: 4 },
      { kind: 'nest_module', name: 'Baz', qualified_name: 'apps/api/src/baz/baz.module.ts::Baz',
        file_path: 'apps/api/src/baz/baz.module.ts', line_start: 2, line_end: 3,
        extra: { decorators: ['Module'] } },
    ], []);
    const rule: ActiveRule = {
      id: 'naming-pattern:Module->Module', primitive: 'naming-pattern',
      description: 'd', when: { kind: 'class', decorators_include: ['Module'] },
      must: { name_suffix: 'Module' }, scope: 'all',
    };
    const r = validateRepo(db, [rule]);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]!.location).toMatchObject({
      kind: 'node',
      qualified_name: 'apps/api/src/baz/baz.module.ts::Baz',
    });
    db.close();
  });

  it('decorator-required with kind:class fires on @Module class missing required decorator', () => {
    const db = new Database(':memory:');
    db.syncFile('a.ts', [
      { kind: 'file', name: 'a.ts', qualified_name: 'a.ts', file_path: 'a.ts' },
      { kind: 'nest_module', name: 'A', qualified_name: 'a.ts::A',
        file_path: 'a.ts', line_start: 1, line_end: 5, extra: { decorators: ['Module'] } },
    ], []);
    const rule: ActiveRule = {
      id: 'r', primitive: 'decorator-required', description: 'd',
      when: { kind: 'class', decorators_include: ['Module'] },
      must: { decorator: 'Global' }, scope: 'all',
    };
    expect(validateRepo(db, [rule]).violations).toHaveLength(1);
    db.close();
  });
});

describe('engine: version-tag stripping (naming-pattern)', () => {
  it('passes a versioned class name that ends with suffix after stripping', () => {
    const db = new Database(':memory:');
    seedClass(db, 'apps/api/booking.module.ts', 'BookingsModule_2024_08_13', ['Module']);
    const moduleRule: ActiveRule = {
      id: 'naming-pattern:Module->Module',
      primitive: 'naming-pattern',
      description: 'Module classes end in Module',
      when: { kind: 'class', decorators_include: ['Module'] },
      must: { name_suffix: 'Module' },
      scope: 'new',
    };
    expect(validateRepo(db, [moduleRule]).violations).toEqual([]);
    db.close();
  });
});

describe('exception filtering', () => {
  it('silences a violation whose key matches an active exception', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth.ts', 'AuthHandler', ['Controller']);
    const silenced = new Set([
      `${namingRule.id}|node::src/auth.ts::AuthHandler`,
    ]);
    const result = validateRepo(db, [namingRule], silenced);
    expect(result.violations).toHaveLength(0);
    expect(result.silenced_count).toBe(1);
    expect(result.raw_count).toBe(1);
    db.close();
  });

  it('passes through unmatched silenced keys without affecting results', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/auth.ts', 'AuthHandler', ['Controller']);
    const silenced = new Set(['some-other-rule|node::not-this-one']);
    const result = validateRepo(db, [namingRule], silenced);
    expect(result.violations).toHaveLength(1);
    expect(result.silenced_count).toBe(0);
    db.close();
  });
});

describe('engine: parent_has_annotation (method-level decorator-required)', () => {
  const methodThrottleRule: ActiveRule = {
    id: 'decorator-required:method:Controller>>Throttle',
    primitive: 'decorator-required',
    description: 'Methods of @Controller classes must have @Throttle',
    when: { kind: 'method', parent_has_annotation: ['Controller'] },
    must: { decorator: 'Throttle' },
    scope: 'new',
  };

  function seedClassWithMethod(
    db: Database,
    filePath: string,
    className: string,
    classDecorators: string[],
    methodName: string,
    methodDecorators: string[],
  ): void {
    const classQname = `${filePath}::${className}`;
    db.syncFile(
      filePath,
      [
        {
          kind: 'file',
          name: filePath.split('/').pop()!,
          qualified_name: filePath,
          file_path: filePath,
          line_start: 1,
          line_end: 30,
        },
        {
          kind: 'class',
          name: className,
          qualified_name: classQname,
          file_path: filePath,
          line_start: 5,
          line_end: 25,
          extra: { decorators: classDecorators },
        },
        {
          kind: 'method',
          name: methodName,
          qualified_name: `${classQname}::${methodName}`,
          file_path: filePath,
          line_start: 10,
          line_end: 14,
          parent_qualified: classQname,
          extra: { decorators: methodDecorators },
        },
      ],
      [],
    );
  }

  it('flags a method on a @Controller class missing @Throttle', () => {
    const db = new Database(':memory:');
    seedClassWithMethod(
      db,
      'src/auth.controller.ts',
      'AuthController',
      ['Controller'],
      'login',
      ['Get'],
    );
    const { violations: v } = validateRepo(db, [methodThrottleRule]);
    expect(v).toHaveLength(1);
    expect(v[0]!.rule_id).toBe(methodThrottleRule.id);
    expect(v[0]!.location).toMatchObject({
      kind: 'node',
      qualified_name: 'src/auth.controller.ts::AuthController::login',
    });
    db.close();
  });

  it('passes when the method has the required decorator', () => {
    const db = new Database(':memory:');
    seedClassWithMethod(
      db,
      'src/auth.controller.ts',
      'AuthController',
      ['Controller'],
      'login',
      ['Get', 'Throttle'],
    );
    expect(validateRepo(db, [methodThrottleRule]).violations).toEqual([]);
    db.close();
  });

  it('skips methods whose parent does not have the required parent annotation', () => {
    const db = new Database(':memory:');
    seedClassWithMethod(
      db,
      'src/foo.service.ts',
      'FooService',
      ['Injectable'], // not a Controller
      'doStuff',
      [],
    );
    expect(validateRepo(db, [methodThrottleRule]).violations).toEqual([]);
    db.close();
  });

  it('skips methods whose parent qualified is missing', () => {
    const db = new Database(':memory:');
    db.syncFile(
      'src/loose.ts',
      [
        {
          kind: 'file',
          name: 'loose.ts',
          qualified_name: 'src/loose.ts',
          file_path: 'src/loose.ts',
        },
        {
          kind: 'method',
          name: 'orphan',
          qualified_name: 'src/loose.ts::orphan',
          file_path: 'src/loose.ts',
          // no parent_qualified
        },
      ],
      [],
    );
    expect(validateRepo(db, [methodThrottleRule]).violations).toEqual([]);
    db.close();
  });
});

describe('validate (pure)', () => {
  it('feeds raw NodeView arrays through the engine without a DB', () => {
    const nodes = [
      {
        qualified_name: 'a.ts::Foo',
        kind: 'class' as const,
        name: 'Foo',
        file_path: 'a.ts',
        line: 1,
        decorators: ['Controller'],
        parent_qualified: null,
      },
    ];
    const v = validate(nodes, [namingRule]);
    expect(v).toHaveLength(1);
  });

  it('nodeView converts a NodeRow with extra JSON to decorators', () => {
    const db = new Database(':memory:');
    seedClass(db, 'src/x.ts', 'X', ['Controller', 'UseGuards']);
    const rows = db.queryNodes({ kind: 'class' });
    const view = nodeView(rows[0]!);
    expect(view.decorators).toEqual(['Controller', 'UseGuards']);
    db.close();
  });
});
