// Copies non-TypeScript server assets next to the compiled output (tsc does not copy them).
/* global URL */
import { copyFileSync } from 'node:fs';

copyFileSync(
  new URL('../src/server/auth/common-passwords.txt', import.meta.url),
  new URL('../dist/server/auth/common-passwords.txt', import.meta.url),
);
