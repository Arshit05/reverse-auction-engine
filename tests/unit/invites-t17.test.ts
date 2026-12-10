// T17 unit tests: invite schema, list mapping and the buyer-page helpers.
import { describe, expect, it } from 'vitest';
import { toInviteListItem } from '../../src/server/api/routes/invites.ts';
import { createInviteSchema } from '../../src/shared/schemas.ts';
import {
  checkInviteLabel, inviteActions, inviteCountsText, inviteLabelText, inviteStatusLabel,
} from '../../src/web/pages/setup/invite-format.ts';

const ID = '7b0e1c2a-3d4e-4f5a-8b6c-7d8e9f0a1b2c';

describe('createInviteSchema', () => {
  it('accepts an empty body, a trimmed label and a replaces id', () => {
    expect(createInviteSchema.parse({})).toEqual({});
    expect(createInviteSchema.parse({ label: '  Acme  ', replaces: ID })).toEqual({ label: 'Acme', replaces: ID });
  });

  it('rejects long, blank or control-character labels, bad ids and unknown keys', () => {
    for (const body of [
      { label: 'x'.repeat(61) }, { label: '   ' }, { label: 'a\nb' }, { label: 'a\u0000' },
      { replaces: 'nope' }, { token: 'x' }, { label: 5 },
    ]) {
      expect(createInviteSchema.safeParse(body).success).toBe(false);
    }
    expect(createInviteSchema.parse({ label: 'x'.repeat(60) }).label).toHaveLength(60);
    expect(createInviteSchema.parse({ label: 'Société Générale' }).label).toBe('Société Générale');
  });
});

describe('toInviteListItem', () => {
  it('maps only allow-listed fields to ISO times', () => {
    const t = new Date('2026-12-06T10:00:00Z');
    const row = {
      id: ID, label: 'A', status: 'registered' as const, created_at: t, expires_at: t, used_at: t, revoked_at: null,
      token_hash: 'f'.repeat(64), seller_id: ID,
    };
    expect(toInviteListItem(row)).toEqual({
      id: ID, label: 'A', status: 'registered', createdAt: t.toISOString(), expiresAt: t.toISOString(),
      usedAt: t.toISOString(), revokedAt: null,
    });
  });
});

describe('invite page helpers', () => {
  it('labels every status in plain words', () => {
    expect(inviteStatusLabel('unused')).toBe('Not used yet');
    expect(inviteStatusLabel('registered')).toBe('Registered');
    expect(inviteStatusLabel('expired')).toBe('Expired');
    expect(inviteStatusLabel('revoked')).toBe('Revoked');
    expect(inviteLabelText(null)).toBe('(no label)');
    expect(inviteLabelText('Acme')).toBe('Acme');
  });

  it('offers revoke only for unused links and replace for unused or expired', () => {
    expect(inviteActions({ status: 'unused' })).toEqual({ revoke: true, replace: true });
    expect(inviteActions({ status: 'expired' })).toEqual({ revoke: false, replace: true });
    expect(inviteActions({ status: 'registered' })).toEqual({ revoke: false, replace: false });
    expect(inviteActions({ status: 'revoked' })).toEqual({ revoke: false, replace: false });
  });

  it('shows registered and unused counts separately', () => {
    expect(inviteCountsText(3, 4)).toBe('3 registered, 4 unused links');
    expect(inviteCountsText(0, 1)).toBe('0 registered, 1 unused link');
  });

  it('checks the label like the server', () => {
    expect(checkInviteLabel('   ')).toEqual({});
    expect(checkInviteLabel(' Acme ')).toEqual({ label: 'Acme' });
    expect(checkInviteLabel('x'.repeat(61)).error).toMatch(/60/);
    expect(checkInviteLabel('a\tb').error).toBeTruthy();
  });
});
