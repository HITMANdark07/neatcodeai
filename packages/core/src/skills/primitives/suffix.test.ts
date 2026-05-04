import { describe, expect, it } from 'vitest';
import { findStrongestSuffix, hasSuffixBoundary } from './suffix.js';

describe('hasSuffixBoundary', () => {
  it('accepts suffixes that begin with a separator', () => {
    expect(hasSuffixBoundary('user.service.ts', 11)).toBe(true); // ".service.ts"
    expect(hasSuffixBoundary('login-form.tsx', 9)).toBe(true);   // "-form.tsx"
    expect(hasSuffixBoundary('AppModule', 9)).toBe(true);        // whole name
  });

  it('accepts CamelCase breaks (lowercase → uppercase)', () => {
    expect(hasSuffixBoundary('BookingController', 10)).toBe(true); // "Controller"
    expect(hasSuffixBoundary('UserModule', 6)).toBe(true);         // "Module"
  });

  it('rejects mid-word fragments', () => {
    expect(hasSuffixBoundary('UserService', 5)).toBe(false);  // "rvice"
    expect(hasSuffixBoundary('user.service.ts', 8)).toBe(false); // "rvice.ts"
    expect(hasSuffixBoundary('LoginWrapper.tsx', 8)).toBe(false); // "pper.tsx"
  });
});

describe('findStrongestSuffix', () => {
  it('finds CamelCase suffix when names share a class-name suffix', () => {
    const r = findStrongestSuffix(
      ['BookingController', 'UserController', 'EventController', 'TeamController', 'PaymentController'],
      0.95,
      3,
    );
    expect(r).toEqual({ suffix: 'Controller', count: 5 });
  });

  it('finds .service.ts when names mix CamelCase + dotted', () => {
    const names = [
      'auth.service.ts',
      'booking.service.ts',
      'channels.service.ts',
      'event.service.ts',
      'user.service.ts',
    ];
    const r = findStrongestSuffix(names, 0.95, 3);
    expect(r?.suffix).toBe('.service.ts');
  });

  it('falls back to a shorter clean suffix when longer ones fail threshold', () => {
    // Mix of *Service.ts and *.service.ts: neither ".service.ts" nor
    // "Service.ts" hits 0.95 alone, but ".ts" (the only shared meaningful
    // suffix) does — because every name ends in .ts at a separator boundary.
    const names = [
      'auth.service.ts',
      'BookingService.ts',
      'UserService.ts',
      'event.service.ts',
      'TeamService.ts',
    ];
    const r = findStrongestSuffix(names, 0.95, 3);
    expect(r?.suffix).toBe('.ts');
  });

  it('prefers separator-prefixed suffix when count ties', () => {
    // 5 names all end in either ".service.ts" or "service.ts" depending on
    // boundary detection. We want ".service.ts" (separator prefix) to win.
    const names = [
      'auth.service.ts',
      'booking.service.ts',
      'channels.service.ts',
      'event.service.ts',
      'user.service.ts',
    ];
    const r = findStrongestSuffix(names, 0.95, 7);
    expect(r?.suffix).toBe('.service.ts');
  });

  it('rejects mid-word fragments at any threshold', () => {
    // The classic "rvice.ts" case: with threshold=0.5 and minLen=3, the
    // helper must NOT return a fragment that begins mid-word.
    const names = [
      'auth.service.ts',
      'BookingService.ts',
      'UserService.ts',
      'event.service.ts',
      'TeamService.ts',
    ];
    const r = findStrongestSuffix(names, 0.5, 3);
    expect(r).not.toBeNull();
    expect(r!.suffix.charAt(0)).not.toMatch(/[a-z]/);
  });

});
