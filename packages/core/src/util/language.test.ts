import { describe, expect, it } from 'vitest';
import { languageFromPath, nodeLanguage } from './language.js';

describe('languageFromPath', () => {
  it.each([
    ['src/foo.ts', 'typescript'],
    ['Component.tsx', 'typescript'],
    ['util.js', 'javascript'],
    ['App.jsx', 'javascript'],
    ['esm.mjs', 'javascript'],
    ['cjs.cjs', 'javascript'],
    ['service.py', 'python'],
    ['types.pyi', 'python'],
    ['main.go', 'go'],
    ['lib.rs', 'rust'],
    ['README.md', 'unknown'],
    ['package.json', 'unknown'],
    ['', 'unknown'],
  ])('"%s" → %s', (path, expected) => {
    expect(languageFromPath(path)).toBe(expected);
  });

  it('is case-insensitive on extension', () => {
    expect(languageFromPath('SRC/Foo.TS')).toBe('typescript');
    expect(languageFromPath('App.JSX')).toBe('javascript');
  });
});

describe('nodeLanguage', () => {
  it('reads file_path off a NodeRow-shaped object', () => {
    expect(nodeLanguage({ file_path: 'apps/api/src/booking.ts' })).toBe('typescript');
    expect(nodeLanguage({ file_path: 'lib/util.go' })).toBe('go');
  });
});
