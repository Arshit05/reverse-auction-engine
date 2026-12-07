// Audit writer (SEC-021). Pass the transaction client so the event commits with the change it records.
import type pg from 'pg';
import type { Id } from '../shared/types.ts';

export type AuditType =
  | 'login_succeeded' | 'login_failed' | 'account_created' | 'buyer_seeded' | 'password_reset'
  | 'invite_created' | 'invite_accepted' | 'invite_revoked' | 'profile_submitted' | 'profile_resubmitted'
  | 'seller_approved' | 'seller_rejected' | 'auction_published' | 'rules_accepted'
  | 'bid_accepted' | 'auction_cancelled' | 'auction_extended' | 'auction_closed'
  | 'award_auto' | 'award_override'
  | 'auction_started' | 'auction_start_deferred' | 'join_requests_lapsed'
  // Rev 9 (SEC-107): never GSTIN, phone or contact name in data.
  | 'join_requested' | 'join_request_approved' | 'join_request_rejected' | 'auction_rescheduled'
  | 'display_name_set';

export interface AuditEvent {
  type: AuditType;
  auctionId?: Id | null;
  actorUserId?: Id | null; // null = system or unknown
  /** Never put passwords, tokens, cookies or session ids here (SEC-050). */
  data?: Record<string, unknown>;
  ip?: string | null;
}

export async function writeAudit(db: Pick<pg.ClientBase, 'query'>, event: AuditEvent): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (type, auction_id, actor_user_id, data, ip)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      event.type,
      event.auctionId ?? null,
      event.actorUserId ?? null,
      JSON.stringify(event.data ?? {}),
      event.ip ?? null,
    ],
  );
}
