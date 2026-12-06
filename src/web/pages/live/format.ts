// Pure text and time helpers for the live rooms.
import type { AuctionState, BidRejectReason, SellerAuctionState } from '../../../shared/types.ts';

const rejectMessages = new Map<BidRejectReason, string>([
  ['invalid_input', 'The amount is not valid.'],
  ['rate_limited', 'Too many bids at once. Wait a moment and try again.'],
  ['service_unavailable', 'The service could not process the bid. Try again.'],
  ['not_invited', 'You are not invited to this auction.'],
  ['not_approved', 'The buyer has not approved you yet.'],
  ['rules_not_accepted', 'Accept the rules and terms first.'],
  ['not_started', 'The auction has not started.'],
  ['ended', 'The auction has ended.'],
  ['cancelled', 'The auction was cancelled.'],
  ['above_ceiling', 'The amount is above the ceiling price.'],
  ['own_step', 'You must go below your own last bid by at least the minimum step.'],
  ['equals_l1', 'The amount equals the current lowest price.'],
  ['l1_step', 'To take the lowest price you must beat it by at least the minimum step.'],
  ['request_id_reused', 'The bid could not be processed. Send it again.'],
]);

export function rejectMessage(reason: BidRejectReason): string {
  return rejectMessages.get(reason) ?? 'The bid was not accepted.';
}

export function remainingMs(targetIso: string, clockOffsetMs: number, now: number): number {
  return Math.max(0, Date.parse(targetIso) - (now + clockOffsetMs));
}

export function formatDuration(ms: number): string {
  const total = Math.ceil(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const rest = `${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
  return hours > 0 ? `${hours}:${rest}` : rest;
}

export function isOpen(state: AuctionState | SellerAuctionState): boolean {
  return state === 'scheduled' || state === 'live';
}

/** The last two minutes of a live auction read as "closing soon" (display only; the server decides when it ends). */
export const CLOSING_SOON_MS = 120_000;

export function isClosingSoon(state: AuctionState | SellerAuctionState, leftMs: number | null): boolean {
  return state === 'live' && leftMs !== null && leftMs > 0 && leftMs <= CLOSING_SOON_MS;
}

const clock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', timeStyle: 'medium' });

export function timeIST(iso: string): string {
  return `${clock.format(new Date(iso))} IST`;
}
