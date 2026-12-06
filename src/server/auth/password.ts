// Password hashing (SEC-001) and policy (SEC-002).
import { hash, verify } from '@node-rs/argon2';
import { PASSWORD_MAX, PASSWORD_MIN } from '../../shared/schemas.ts';

// argon2id is the library default algorithm; the parameters are the OWASP minimum (19 MiB, t=2, p=1).
const ARGON2_OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

// Common passwords long enough to pass the length rule. Compared case-insensitively.
const COMMON_PASSWORDS = new Set([
  '123456789012', '1234567890123', '12345678901234', '123123123123', '111111111111',
  '000000000000', '123456123456', '1q2w3e4r5t6y', '1qaz2wsx3edc', 'qwertyuiop12',
  'qwertyuiop123', 'qwerty123456', 'qwertyqwerty', 'qwertyuiopasdfghjkl', 'asdfghjkl123',
  'password1234', 'password12345', 'password123456', 'passwordpassword', 'password@123',
  'p@ssw0rd1234', 'passw0rd1234', 'iloveyou1234', 'welcome12345', 'welcome@1234',
  'admin1234567', 'administrator', 'letmein12345', 'changeme1234', 'abcdefghijkl',
  'abc123456789', 'aaaaaaaaaaaa', 'football1234', 'sunshine1234', 'princess1234',
  'trustno1trustno1', 'monkey123456', 'dragon123456', 'india@123456', 'indiaindia123',
]);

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
