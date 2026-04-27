import { relative, sep } from 'node:path';

export function toRelativePosix(filePath: string, repoRoot: string): string {
  return relative(repoRoot, filePath).split(sep).join('/');
}
