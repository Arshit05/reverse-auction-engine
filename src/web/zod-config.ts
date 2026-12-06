// Must be the first import of main.tsx: the CSP forbids eval (SEC-044), so zod has to be told not to compile
// validators (or probe for eval) before any module builds a schema.
import { z } from 'zod';

z.config({ jitless: true });
