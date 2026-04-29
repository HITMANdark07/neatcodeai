import { describe, it, expect } from 'vitest';
import { hashContent } from './hash.js';

describe('hashContent', () => {
  it('returns deterministic SHA-256 hex', () => {
    const h1 = hashContent('hello');
    const h2 = hashContent('hello');
    expect(h1).toBe(h2);
    expect(h1).toBe(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    );
  });

  it('differs for different inputs', () => {
    expect(hashContent('a')).not.toBe(hashContent('b'));
  });

  it('handles Buffer input', () => {
    expect(hashContent(Buffer.from('hello'))).toBe(hashContent('hello'));
  });
});
