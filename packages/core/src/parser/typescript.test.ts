import { describe, it, expect } from 'vitest';
import { TypeScriptAdapter } from './typescript.js';

const NEST_SERVICE = `
import { Injectable } from '@nestjs/common';
import { UserRepository } from '../users/user.repository';

@Injectable()
export class AuthService {
  constructor(private userRepo: UserRepository) {}

  async login(email: string): Promise<string> {
    return 'token';
  }

  async logout(): Promise<void> {}
}
`;

const NEST_MODULE = `
import { Module } from '@nestjs/common';
import { AuthService } from './auth.service';

@Module({
  providers: [AuthService],
  exports: [AuthService],
})
export class AuthModule {}
`;

const TOP_LEVEL_FUNCTIONS = `
export function add(a: number, b: number): number {
  return a + b;
}

function helper() {}
`;

const NEST_CONTROLLER_WITH_GUARDS = `
import { Controller, Post, Get, UseGuards, UseInterceptors } from '@nestjs/common';
import { PermissionsGuard } from './guards/permissions.guard';
import { OptionalApiAuthGuard } from './guards/optional-api-auth.guard';
import { ApiAuthGuard } from './guards/api-auth.guard';
import { BookingUidGuard } from './guards/booking-uid.guard';
import { LoggingInterceptor } from './interceptors/logging.interceptor';

@Controller('/v2/bookings')
@UseGuards(PermissionsGuard)
@UseInterceptors(LoggingInterceptor)
export class BookingsController {
  @Post('/')
  @UseGuards(OptionalApiAuthGuard)
  createBooking(): void {}

  @Get('/:uid')
  @UseGuards(ApiAuthGuard, BookingUidGuard)
  getBooking(): void {}
}
`;

describe('TypeScriptAdapter', () => {
  const adapter = new TypeScriptAdapter();

  it('matches .ts and .tsx but not .d.ts or .js', () => {
    expect(adapter.matches('foo.ts')).toBe(true);
    expect(adapter.matches('foo.tsx')).toBe(true);
    expect(adapter.matches('foo.d.ts')).toBe(false);
    expect(adapter.matches('foo.js')).toBe(false);
  });

  it('extracts file/class/method nodes and import/inject/contains edges', () => {
    const result = adapter.parse(
      '/repo/src/auth/auth.service.ts',
      NEST_SERVICE,
      '/repo',
    );

    const fileNode = result.nodes.find((n) => n.kind === 'file');
    expect(fileNode?.qualified_name).toBe('src/auth/auth.service.ts');
    expect(fileNode?.name).toBe('auth.service.ts');

    const classNode = result.nodes.find((n) => n.kind === 'class');
    expect(classNode?.name).toBe('AuthService');
    expect(classNode?.qualified_name).toBe('src/auth/auth.service.ts::AuthService');
    expect(classNode?.extra).toMatchObject({
      decorators: ['Injectable'],
      isInjectable: true,
      isController: false,
    });

    const methods = result.nodes.filter((n) => n.kind === 'method');
    expect(methods.map((m) => m.name).sort()).toEqual(['login', 'logout']);

    const imports = result.edges
      .filter((e) => e.kind === 'imports')
      .map((e) => e.target_qualified)
      .sort();
    expect(imports).toEqual(['../users/user.repository', '@nestjs/common']);

    const injects = result.edges.find((e) => e.kind === 'injects');
    expect(injects?.target_qualified).toBe('UserRepository');
    expect(injects?.confidence).toBe('INFERRED');

    const contains = result.edges.filter((e) => e.kind === 'contains');
    expect(contains).toHaveLength(3);
  });

  it('marks @Module-decorated classes as nest_module', () => {
    const result = adapter.parse(
      '/repo/src/auth/auth.module.ts',
      NEST_MODULE,
      '/repo',
    );
    const moduleNode = result.nodes.find((n) => n.name === 'AuthModule');
    expect(moduleNode?.kind).toBe('nest_module');
  });

  it('emits decorated-by edges for @UseGuards / @UseInterceptors arguments at class and method level', () => {
    const result = adapter.parse(
      '/repo/src/bookings/bookings.controller.ts',
      NEST_CONTROLLER_WITH_GUARDS,
      '/repo',
    );

    const decorEdges = result.edges.filter((e) => e.kind === 'decorated-by');

    const cls = 'src/bookings/bookings.controller.ts::BookingsController';
    const create = `${cls}.createBooking`;
    const get = `${cls}.getBooking`;

    // Class-level: PermissionsGuard (UseGuards) + LoggingInterceptor (UseInterceptors)
    const classEdges = decorEdges.filter((e) => e.source_qualified === cls);
    expect(classEdges.map((e) => e.target_qualified).sort()).toEqual([
      'LoggingInterceptor',
      'PermissionsGuard',
    ]);
    const guardClassEdge = classEdges.find(
      (e) => e.target_qualified === 'PermissionsGuard',
    );
    expect(guardClassEdge?.extra).toEqual({ decorator: 'UseGuards' });
    expect(guardClassEdge?.confidence).toBe('INFERRED');
    const interceptorEdge = classEdges.find(
      (e) => e.target_qualified === 'LoggingInterceptor',
    );
    expect(interceptorEdge?.extra).toEqual({ decorator: 'UseInterceptors' });

    // Method createBooking: only OptionalApiAuthGuard
    const createEdges = decorEdges.filter((e) => e.source_qualified === create);
    expect(createEdges.map((e) => e.target_qualified)).toEqual([
      'OptionalApiAuthGuard',
    ]);

    // Method getBooking: ApiAuthGuard + BookingUidGuard (multi-arg @UseGuards)
    const getEdges = decorEdges.filter((e) => e.source_qualified === get);
    expect(getEdges.map((e) => e.target_qualified).sort()).toEqual([
      'ApiAuthGuard',
      'BookingUidGuard',
    ]);
    expect(getEdges[0]!.extra).toEqual({ decorator: 'UseGuards' });
  });

  it('extracts named top-level functions', () => {
    const result = adapter.parse(
      '/repo/src/util.ts',
      TOP_LEVEL_FUNCTIONS,
      '/repo',
    );
    const fns = result.nodes
      .filter((n) => n.kind === 'function')
      .map((n) => n.name)
      .sort();
    expect(fns).toEqual(['add', 'helper']);
  });
});
