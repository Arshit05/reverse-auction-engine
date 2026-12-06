// Environment configuration. Error messages name variables but never echo values (SEC-050, SEC-061).
import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\/.+/),
  SESSION_SECRET: z.string().refine((s) => Buffer.byteLength(s, 'utf8') >= 32),
  APP_ORIGIN: z.string().refine((s) => URL.canParse(s) && new URL(s).origin === s),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  // Local development only; ignored in production (D-15).
  DEV_SIGNUP_LIMIT_MULTIPLIER: z.coerce.number().int().min(1).max(1000).default(1),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
});

export interface Config {
  databaseUrl: string;
  sessionSecret: string;
  appOrigin: string;
  port: number;
  isProduction: boolean;
  /** Multiplies the per-IP sign-up limits. Always 1 in production. */
  signupLimitMultiplier?: number;
}

/**
 * The server never needs the owner-role URL (CR-1). Removes it from the environment so it is not
 * readable through process.env if the process is compromised. Call before anything else.
 */
export function scrubMigrationUrl(env: Record<string, string | undefined>): void {
  delete env.MIGRATION_DATABASE_URL;
  delete env.TEST_MIGRATION_DATABASE_URL;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  // An empty value (as in a copied .env.example) means "not set".
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const parsed = envSchema.safeParse(present);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
    throw new Error(`Missing or invalid environment variables: ${names.join(', ')}`);
  }
  const e = parsed.data;
  if (e.NODE_ENV === 'production' && !e.APP_ORIGIN.startsWith('https://')) {
    throw new Error('Missing or invalid environment variables: APP_ORIGIN');
  }
  return {
    databaseUrl: e.DATABASE_URL,
    sessionSecret: e.SESSION_SECRET,
    appOrigin: e.APP_ORIGIN,
    port: e.PORT,
    isProduction: e.NODE_ENV === 'production',
    signupLimitMultiplier: e.NODE_ENV === 'production' ? 1 : e.DEV_SIGNUP_LIMIT_MULTIPLIER,
  };
}
