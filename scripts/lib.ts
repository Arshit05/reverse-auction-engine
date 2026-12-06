// Shared by the operator scripts (SEC-007). Passwords are prompted for, never taken from arguments.
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { checkPasswordPolicy } from '../src/server/auth/password.ts';
import { loginSchema } from '../src/shared/schemas.ts';

/**
 * Runs a script against the URL in the named variable (default DATABASE_URL, the app role).
 * Only `npm run migrate` passes MIGRATION_DATABASE_URL (the owner role, CR-1).
 * Prints only the error message on failure.
 */
export async function runScript(
  work: (pool: pg.Pool) => Promise<void>,
  urlVariable: 'DATABASE_URL' | 'MIGRATION_DATABASE_URL' = 'DATABASE_URL',
): Promise<void> {
  const url = process.env[urlVariable];
  if (!url) {
    console.error(`Missing environment variable: ${urlVariable}`);
    process.exitCode = 1;
    return;
  }
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 5000 });
  try {
    await work(pool);
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

export function normaliseEmail(input: string): string {
  const parsed = loginSchema.shape.email.safeParse(input);
  if (!parsed.success) throw new Error('Invalid email address.');
  return parsed.data;
}

export function assertPassword(password: string, email: string): void {
  const problem = checkPasswordPolicy(password, email);
  if (problem) throw new Error(`Password rejected: ${problem}.`);
}

export function emailArgument(): string {
  const { values } = parseArgs({ options: { email: { type: 'string' } } });
  if (!values.email) throw new Error('Usage: --email <address>');
  return normaliseEmail(values.email);
}

function readHiddenLine(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  return new Promise((resolve, reject) => {
    rl.once('line', (line) => {
      resolve(line);
      rl.close();
      process.stdout.write('\n');
    });
    rl.once('close', () => reject(new Error('Cancelled.'))); // no effect after a line was read
  });
}

/** Interactive: hidden, typed twice. Piped input: the first line. */
export async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    for await (const line of createInterface({ input: process.stdin })) return line;
    throw new Error('No password supplied.');
  }
  const first = await readHiddenLine('Password: ');
  if ((await readHiddenLine('Repeat password: ')) !== first) throw new Error('Passwords do not match.');
  return first;
}
