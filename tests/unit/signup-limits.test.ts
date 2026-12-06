import { describe, expect, it, vi } from 'vitest';
import { createSignupLimiter } from '../../src/server/auth/signup-limits.ts';

const HOUR = 3_600_000;

describe('sign-up limiter (SEC-082)', () => {
  it('allows 5 per hour per IP, then refuses; another IP is unaffected', () => {
    const l = createSignupLimiter(() => undefined);
    for (let i = 0; i < 5; i++) expect(l.take('1.1.1.1', { global: true })).toBe(true);
    expect(l.take('1.1.1.1', { global: true })).toBe(false);
    expect(l.take('2.2.2.2', { global: true })).toBe(true);
  });

  it('groups IPv6 addresses in one subnet (same grouping as login) into one budget', () => {
    const l = createSignupLimiter(() => undefined);
    for (let i = 0; i < 5; i++) expect(l.take(`2001:db8:1:2::${i + 1}`, { global: true })).toBe(true);
    expect(l.take('2001:db8:1:2:ffff:ffff:ffff:ffff', { global: true })).toBe(false);
    expect(l.take('2001:db8:2::1', { global: true })).toBe(true);
  });

  it('allows 20 per 24 h per IP across hourly windows', () => {
    let t = 0;
    const l = createSignupLimiter(() => undefined, () => t);
    let taken = 0;
    for (let h = 0; h < 8; h++) {
      t = h * HOUR + 1;
      for (let i = 0; i < 5; i++) if (l.take('1.1.1.1', { global: false })) taken += 1;
    }
    expect(taken).toBe(20);
    t = 24 * HOUR + 5;
    expect(l.take('1.1.1.1', { global: false })).toBe(true);
  });

  it('caps the global count at 100 per hour, warns once, and spares the invite path', () => {
    let t = 1;
    const warn = vi.fn();
    const l = createSignupLimiter(warn, () => t, { perHour: 1000, perDay: 1000, globalPerHour: 100 });
    for (let i = 0; i < 100; i++) expect(l.take(`10.0.0.${i}`, { global: true })).toBe(true);
    expect(l.take('10.0.1.1', { global: true })).toBe(false);
    expect(l.take('10.0.1.2', { global: true })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(l.take('10.0.1.3', { global: false })).toBe(true); // invite new-account path
    t += HOUR;
    expect(l.take('10.0.1.1', { global: true })).toBe(true);
  });

  it('does not use up an IP slot when the global ceiling refuses', () => {
    const l = createSignupLimiter(() => undefined, () => 1, { perHour: 1, perDay: 5, globalPerHour: 0 });
    expect(l.take('1.1.1.1', { global: true })).toBe(false);
    expect(l.take('1.1.1.1', { global: false })).toBe(true);
  });
});
