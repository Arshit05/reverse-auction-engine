import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { checkPasswordPolicy, parseBlocklist, hashPassword, verifyPassword } from '../../src/server/auth/password.ts';

describe('password policy (SEC-002)', () => {
  it.each([
    ['short-pass1', 'too_short'],
    ['x'.repeat(129), 'too_long'],
    ['Password1234', 'too_common'],
    ['PASSWORD123456', 'too_common'],
    ['iloveyou1234', 'too_common'],
    ['Buyer@Example.com', 'same_as_email'],
    ['correct horse battery', null],
    ['q'.repeat(12), null],
  ])('%s -> %s', (password, expected) => {
    expect(checkPasswordPolicy(password, 'buyer@example.com')).toBe(expected);
  });
});

describe('password blocklist (SEC-081)', () => {
  const file = readFileSync(new URL('../../src/server/auth/common-passwords.txt', import.meta.url), 'utf8');

  it('records source, licence and entry count in the header', () => {
    expect(file).toMatch(/SecLists/);
    expect(file).toMatch(/Licence: MIT/);
    expect(file).toMatch(/commit [0-9a-f]{40}/);
    const entries = parseBlocklist(file);
    expect(file).toContain(`# Entries: ${entries.size}`);
  });

  it('holds only lower-case entries of 12..128 characters, no comments', () => {
    for (const entry of parseBlocklist(file)) {
      expect(entry).toBe(entry.toLowerCase());
      expect([...entry].length).toBeGreaterThanOrEqual(12);
      expect([...entry].length).toBeLessThanOrEqual(128);
      expect(entry.startsWith('#')).toBe(false);
    }
  });

  it('parses comments, blanks and CRLF', () => {
    expect([...parseBlocklist('# c\r\nabc\r\n\r\ndef\n')]).toEqual(['abc', 'def']);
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
