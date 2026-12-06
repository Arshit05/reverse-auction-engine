import { describe, expect, it } from 'vitest';
import { auctionInputSchema, placeBidSchema, profileSchema } from '../../src/shared/schemas.ts';

const bid = {
  auctionId: '3f0e0c8a-1b2d-4c3e-9f10-111213141516',
  amount: '99.50',
  requestId: '9b2e6f1c-5a4d-4e8b-8c7a-0123456789ab',
  confirmedUnusual: false,
};

describe('placeBidSchema', () => {
  it('converts the amount to paise', () => {
    expect(placeBidSchema.parse(bid).amount).toBe(9950);
  });

  it.each([
    { amount: 99.5 },
    { amount: '-1' },
    { amount: '9'.repeat(30) },
    { requestId: 'abc' },
    { extra: 1 },
  ])('rejects %j', (change) => {
    expect(placeBidSchema.safeParse({ ...bid, ...change }).success).toBe(false);
  });
});

describe('auctionInputSchema', () => {
  const auction = {
    product: 'Steel rod', qty: 10, unit: 'tonne', deliveryTerms: 'Delivered Pune',
    ceiling: '100', reserve: '90', step: '1',
    startAt: '2026-12-08T10:00:00+05:30', durationMin: 30,
  };

  it('accepts a valid auction and rejects reserve above ceiling', () => {
    expect(auctionInputSchema.safeParse(auction).success).toBe(true);
    expect(auctionInputSchema.safeParse({ ...auction, reserve: '100.01' }).success).toBe(false);
  });
});

describe('profileSchema', () => {
  const profile = {
    companyName: 'Acme', gstin: '27abcde1234f1z5',
    contactName: 'A', contactPhone: '+919800000000',
  };

  it('upper-cases GSTIN and checks format', () => {
    expect(profileSchema.parse(profile).gstin).toBe('27ABCDE1234F1Z5');
    expect(profileSchema.safeParse({ ...profile, gstin: '27ABCDE' }).success).toBe(false);
  });
});
