// T17: plain-text helpers for the buyer's invite list (no React, unit-tested).
import { INVITE_LABEL_MAX, inviteLabelSchema } from '../../../shared/schemas.ts';
import type { InviteListItem, InviteStatus } from '../../../shared/types.ts';

const statusLabels = new Map<InviteStatus, string>([
  ['unused', 'Not used yet'],
  ['registered', 'Registered'],
  ['expired', 'Expired'],
  ['revoked', 'Revoked'],
]);

export function inviteStatusLabel(status: InviteStatus): string {
  return statusLabels.get(status) ?? status;
}

export function inviteLabelText(label: string | null): string {
  return label ?? '(no label)';
}

/** Only a link that has not been used can be revoked or replaced; expired ones can be replaced. */
export function inviteActions(invite: Pick<InviteListItem, 'status'>): { revoke: boolean; replace: boolean } {
  return { revoke: invite.status === 'unused', replace: invite.status === 'unused' || invite.status === 'expired' };
}

/** "2 registered, 1 unused link" style summary; revoked and expired links are not counted. */
export function inviteCountsText(registered: number, unused: number): string {
  const links = unused === 1 ? 'unused link' : 'unused links';
  return `${registered} registered, ${unused} ${links}`;
}

/** Empty input means no label; otherwise the trimmed text, or an error message. */
export function checkInviteLabel(value: string): { label?: string; error?: string } {
  if (!value.trim()) return {};
  const parsed = inviteLabelSchema.safeParse(value); // same rule as the server
  return parsed.success ? { label: parsed.data } : { error: `Use up to ${INVITE_LABEL_MAX} ordinary characters.` };
}
