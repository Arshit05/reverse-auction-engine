import { describe, expect, it } from 'vitest';
import { checkPasswordPolicy, hashPassword, verifyPassword } from '../../src/server/auth/password.ts';

describe('password policy (SEC-002)', () => {
  it.each([
    ['short-pass1', 'too_short'],
    ['x'.repeat(129), 'too_long'],
    ['Password1234', 'too_common'],
    ['Buyer@Example.com', 'same_as_email'],
    ['correct horse battery', null],
    ['q'.repeat(12), null],
  ])('%s -> %s', (password, expected) => {
    expect(checkPasswordPolicy(password, 'buyer@example.com')).toBe(expected);
  });
});

describe('password hashing (SEC-001)', () => {
  it('uses argon2id with the required parameters and verifies', async () => {
    const hashed = await hashPassword('correct horse battery');
    expect(hashed).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(hashed, 'correct horse battery')).toBe(true);
    expect(await verifyPassword(hashed, 'wrong horse battery')).toBe(false);
  });
});
