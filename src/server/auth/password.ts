// Password hashing (SEC-001) and policy (SEC-002, SEC-081).
import { readFileSync } from 'node:fs';
import { hash, verify } from '@node-rs/argon2';
import { PASSWORD_MAX, PASSWORD_MIN } from '../../shared/schemas.ts';

// argon2id is the library default algorithm; the parameters are the OWASP minimum (19 MiB, t=2, p=1).
const ARGON2_OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

// Blocklist vendored from SecLists (MIT, see the header of common-passwords.txt). Loaded once at startup.
// The path is a fixed repository file, never user input.
const BLOCKLIST_URL = new URL('./common-passwords.txt', import.meta.url);

/** Parses the blocklist file: one lower-case entry per line, lines starting with # are comments. */
export function parseBlocklist(text: string): Set<string> {
  const entries = text.split(/\r?\n/).filter((line) => line !== '' && !line.startsWith('#'));
  return new Set(entries);
}

// eslint-disable-next-line security/detect-non-literal-fs-filename
const COMMON_PASSWORDS = parseBlocklist(readFileSync(BLOCKLIST_URL, 'utf8'));

export type PasswordProblem = 'too_short' | 'too_long' | 'too_common' | 'same_as_email';

export function checkPasswordPolicy(password: string, email: string): PasswordProblem | null {
  const length = [...password].length; // characters, not UTF-16 units
  if (length < PASSWORD_MIN) return 'too_short';
  if (length > PASSWORD_MAX) return 'too_long';
  const lower = password.toLowerCase();
  if (lower === email.trim().toLowerCase()) return 'same_as_email';
  return COMMON_PASSWORDS.has(lower) ? 'too_common' : null;
}

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

export function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  return verify(passwordHash, password);
}
