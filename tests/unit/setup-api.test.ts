// T05 pure helpers: field errors, invite tokens, seller home allow-list.
import { describe, expect, it } from 'vitest';
import { acceptInviteSchema, auctionInputSchema, claimInviteSchema, inviteTokenSchema } from '../../src/shared/schemas.ts';
import { sellerHome } from '../../src/server/api/routes/auctions.ts';
import { parseInput } from '../../src/server/api/http.ts';
import { hashInviteToken, newInviteToken } from '../../src/server/api/routes/invites.ts';

describe('parseInput field errors', () => {
  it('keys by dotted path and uses our codes', () => {
    const r = parseInput(acceptInviteSchema, {
      email: 'a@example.com', password: 'x'.repeat(12), consent: true,
      profile: { companyName: 'Co', gstin: 'bad', contactName: 'N', contactPhone: 'abc' },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.error).toBe('invalid_input');
    expect(r.error.fields).toEqual({ 'profile.gstin': 'invalid_gstin', 'profile.contactPhone': 'invalid_phone' });
  });

  it('uses zod issue codes, never free text, and flags unknown keys', () => {
    const r = parseInput(auctionInputSchema, {
      product: 'p'.repeat(201), qty: 1.5, unit: 'kg', deliveryTerms: 'd', ceiling: '100', reserve: '200',
      step: '1', startAt: '2030-01-01T00:00:00+05:30', durationMin: 10, extra: 1,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    for (const code of Object.values(r.error.fields ?? {})) expect(code).toMatch(/^[a-z_]+$/);
    expect(r.error.fields?.product).toBe('too_big');
    expect(r.error.fields?.qty).toBeDefined();
  });

  it('accepts a GSTIN after upper-casing', () => {
    const r = parseInput(acceptInviteSchema, {
      email: 'A@Example.com', password: 'x'.repeat(12), consent: true,
      profile: { companyName: 'Co', gstin: ' 27aapfu0939f1zv ', contactName: 'N', contactPhone: '+919800000000' },
    });
    expect(r.ok && r.data.profile.gstin).toBe('27AAPFU0939F1ZV');
  });

  it('requires consent: true on accept and claim (SEC-088)', () => {
    const base = {
      email: 'a@example.com', password: 'x'.repeat(12),
      profile: { companyName: 'Co', gstin: '27AAPFU0939F1ZV', contactName: 'N', contactPhone: '+919800000000' },
    };
    for (const consent of [undefined, false, 'true', 1]) {
      const r = parseInput(acceptInviteSchema, { ...base, consent });
      expect(r.ok ? null : r.error.fields).toEqual({ consent: 'consent_required' });
    }
    expect(parseInput(claimInviteSchema, { profile: base.profile, consent: true }).ok).toBe(true);
    expect(parseInput(claimInviteSchema, { profile: base.profile }).ok).toBe(false);
    expect(parseInput(claimInviteSchema, { profile: base.profile, consent: true, email: 'x@example.com' }).ok).toBe(false);
  });
});

describe('invite tokens (SEC-008)', () => {
  it('are 32 random bytes in base64url and unique', () => {
    const a = newInviteToken();
    expect(inviteTokenSchema.safeParse(a).success).toBe(true);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
    expect(newInviteToken()).not.toBe(a);
  });

  it('hash to SHA-256 hex', () => {
    expect(hashInviteToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('sellerHome allow-list (SEC-030)', () => {
  it('copies only allowed fields', () => {
    const row = {
      id: 'a', product: 'p', qty: 1, unit: 'kg', delivery_terms: 'd', state: 'live' as const,
      start_at: new Date('2030-01-01T00:00:00Z'), end_at: new Date('2030-01-01T01:00:00Z'),
      approval_status: null, buyer_id: 'b', reserve_paise: 5, ceiling_paise: 9,
    };
    expect(sellerHome(row)).toEqual({
      id: 'a', product: 'p', qty: 1, unit: 'kg', deliveryTerms: 'd', state: 'live',
      startAt: '2030-01-01T00:00:00.000Z', endAt: '2030-01-01T01:00:00.000Z',
      approvalStatus: 'pending', buyerId: 'b',
    });
  });
});
