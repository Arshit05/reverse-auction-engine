// Pure text helpers for the buyer's listed-auction screens (rev 9, FR-73, FR-77).
import type {
  AuctionState, BuyerJoinRequest, ListingItem, ListingMyStatus, SellerJoinRequest,
} from '../../../shared/types.ts';

export const LISTED_START_RULE = 'A listed auction must start more than 15 minutes from now.';

const statusLabels = new Map<BuyerJoinRequest['status'], string>([
  ['requested', 'Waiting for your decision'],
  ['approved', 'Approved (request)'],
  ['rejected', 'Rejected'],
  ['lapsed', 'Not decided before the start'],
]);

/** A seller who also used an invite link is not shown as "approved by request" only. */
export function requestStatusLabel(request: Pick<BuyerJoinRequest, 'status' | 'alreadyInvited'>): string {
  if (request.status === 'approved' && request.alreadyInvited) return 'Request approved';
  return statusLabels.get(request.status) ?? request.status;
}

/** What the buyer should know before deciding. None of it changes who may bid. */
export function requestNotes(request: Pick<BuyerJoinRequest, 'pairStatus' | 'alreadyInvited'>): string[] {
  const notes: string[] = [];
  if (request.pairStatus === 'approved') notes.push('You approved this company before.');
  if (request.pairStatus === 'rejected') notes.push('You rejected this company before.');
  if (request.alreadyInvited) notes.push('This seller also joined with your invite link.');
  return notes;
}

/** The server allows decisions while scheduled (before the start) or waiting. */
export function canDecide(state: AuctionState): boolean {
  return state === 'scheduled' || state === 'waiting';
}

/**
 * What makes the requests list worth fetching again: a new request, a state change or a supplier approval.
 * Bids change none of these, so a busy room costs the buyer no API calls (SEC-046).
 */
export function requestsReloadKey(state: AuctionState, approvedCount: number, newRequestId: string): string {
  return `${state}|${approvedCount}|${newRequestId}`;
}

export function requestCountText(count: number): string {
  return `${count} join ${count === 1 ? 'request' : 'requests'} to review`;
}

// ---------- Seller side (FR-75, FR-76) ----------
type Tone = 'info' | 'success' | 'warning' | 'danger';
const myStatusBadges = new Map<ListingMyStatus, { label: string; tone: Tone }>([
  ['invited', { label: 'You are invited', tone: 'info' }],
  ['requested', { label: 'Waiting for approval', tone: 'warning' }],
  ['approved', { label: 'Approved', tone: 'success' }],
  ['not_approved', { label: 'Not approved', tone: 'danger' }],
]);

/** Null for a listing the seller can still ask to join. */
export function myStatusBadge(status: ListingMyStatus): { label: string; tone: Tone } | null {
  return myStatusBadges.get(status) ?? null;
}

/**
 * Requests to show in "My requests": those whose auction is no longer in the listing. Approved ones are
 * left out because they already appear under the seller's invitations.
 */
export function requestsOutsideListing(
  requests: readonly SellerJoinRequest[], listings: readonly Pick<ListingItem, 'auctionId'>[],
): SellerJoinRequest[] {
  const listed = new Set(listings.map((item) => item.auctionId));
  return requests.filter((r) => r.status !== 'approved' && !listed.has(r.auctionId));
}

/** What happened to the auction, in plain words. Never a count or a cancel reason. */
export function requestAuctionNote(request: Pick<SellerJoinRequest, 'status' | 'auctionStatus'>): string | null {
  if (request.auctionStatus === 'cancelled') return 'The buyer cancelled this auction.';
  if (request.auctionStatus === 'waiting_new_time') {
    return 'Waiting for a new start time. The buyer will choose it.';
  }
  if (request.status !== 'requested') return null;
  return request.auctionStatus === 'open'
    ? 'Requests are closed. The buyer can still decide until the start.'
    : 'The auction has started.';
}
