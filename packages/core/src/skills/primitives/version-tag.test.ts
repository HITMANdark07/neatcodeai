import { describe, expect, it } from 'vitest';
import { stripVersionTag } from './version-tag.js';

describe('stripVersionTag', () => {
  it('strips _YYYY_MM_DD trailing tags', () => {
    expect(stripVersionTag('BookingsModule_2024_08_13')).toBe('BookingsModule');
    expect(stripVersionTag('SlotsController_2024_09_04')).toBe('SlotsController');
  });

  it('strips _v\\d+ trailing tags', () => {
    expect(stripVersionTag('AuthService_v2')).toBe('AuthService');
    expect(stripVersionTag('AuthService_v1_2_3')).toBe('AuthService');
  });

  it('strips bare _\\d+ trailing tags', () => {
    expect(stripVersionTag('Foo_2')).toBe('Foo');
    expect(stripVersionTag('Bar_42')).toBe('Bar');
  });

  it('leaves un-versioned names alone', () => {
    expect(stripVersionTag('BookingsModule')).toBe('BookingsModule');
    expect(stripVersionTag('Controller')).toBe('Controller');
  });

  it('does not strip names that would become empty', () => {
    expect(stripVersionTag('_2024_08_13')).toBe('_2024_08_13');
  });

  it('strips YYYY_MM_DD without leading underscore at end', () => {
    // The regex matches both `_2024_..` and bare `2024_..` at end
    // (the latter is rare but defensive).
    expect(stripVersionTag('Slots2024_09_04')).toBe('Slots');
  });
});
