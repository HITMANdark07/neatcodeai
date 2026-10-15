import { createRequire } from 'node:module';

// Read from package.json so `neatcode --version` always matches the published
// package. Resolves to packages/cli/package.json from both src/ and dist/.
export const CLI_VERSION: string = (
  createRequire(import.meta.url)('../package.json') as { version: string }
).version;
