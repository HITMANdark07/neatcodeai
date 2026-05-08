import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function findRepoRoot(cwd: string): string | null {
  let dir = resolve(cwd);
  while (true) {
    const candidate = `${dir}/.neatcode`;
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
