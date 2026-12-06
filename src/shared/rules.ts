// Pure auction rules AR-1..AR-8 (PRD section 2, ARCH section 5). No I/O, no clock reads:
// the caller supplies DB server time. All money is integer paise; no floating point maths.
import { MAX_PAISE, MIN_PAISE, type Paise } from './money.ts';
import type { AuctionState, BidRejectReason, OverrideDenial, PriceContext, Rules, SellerAuctionState, Standing } from './types.ts';

export const EXTENSION_WINDOW_MS = 2 * 60 * 1000; // AR-5: "last 2 minutes"
export const EXTENSION_MS = 2 * 60 * 1000; // AR-5: adds 2 minutes
export const MAX_EXTENSIONS = 10; // AR-5
export const MIN_OVERRIDE_REASON_LENGTH = 10; // PRD 3.4 rule 5

const isPaise = (value: Paise): boolean =>
  Number.isSafeInteger(value) && value >= MIN_PAISE && value <= MAX_PAISE;

/** AR-6: more than 10% below L1, i.e. amount < 0.9 * L1, in integer maths. Exactly 10% is not unusual. */
export function isUnusualBid(amountPaise: Paise, l1Paise: Paise | null): boolean {
  return l1Paise !== null && amountPaise * 10 < l1Paise * 9;
}

/** First failing rule, or null if the bid is acceptable on price (AR-1, AR-2, AR-3, AR-6). */
export function validateBid(
  input: PriceContext & { amountPaise: Paise; confirmedUnusual: boolean },
): BidRejectReason | null {
  const { amountPaise: amount, ceilingPaise, stepPaise, ownBestPaise, l1Paise } = input;
  // Defence in depth: the zod schema already enforces this range (SEC-040).
  if (!isPaise(amount)) return 'invalid_input';
  if (amount > ceilingPaise) return 'above_ceiling'; // AR-1
  if (ownBestPaise !== null && amount > ownBestPaise - stepPaise) return 'own_step'; // AR-2
  if (l1Paise !== null) {
    if (amount === l1Paise) return 'equals_l1'; // AR-3
    if (amount < l1Paise && amount > l1Paise - stepPaise) return 'l1_step'; // AR-3
  }
  if (isUnusualBid(amount, l1Paise) && !input.confirmedUnusual) return 'needs_confirmation'; // AR-6
  return null;
}

/** Highest amount that may take or keep L1: L1 - step (else ceiling), never above own - step; null if none (FR-10). */
export function nextValidBid(context: PriceContext): Paise | null {
  const { ceilingPaise, stepPaise, ownBestPaise, l1Paise } = context;
  let next = l1Paise === null ? ceilingPaise : Math.min(l1Paise - stepPaise, ceilingPaise);
  if (ownBestPaise !== null) next = Math.min(next, ownBestPaise - stepPaise);
  return next >= MIN_PAISE ? next : null;
}

/** AR-4: by lowest amount, then earlier lock sequence. Ranks are 1..n with no ties. Input is not mutated. */
export function rankStandings(standings: readonly Standing[]): (Standing & { rank: number })[] {
  return [...standings]
    .sort((a, b) => a.bestPaise - b.bestPaise || a.bestSeq - b.bestSeq)
    .map((standing, index) => ({ ...standing, rank: index + 1 }));
}

/** AR-5: an L1 change with less than 2 minutes left adds 2 minutes to the end time, at most 10 times. */
export function applyExtension(input: {
  now: Date;
  endAt: Date;
  extCount: number;
  l1Changed: boolean;
}): { endAt: Date; extCount: number } {
  const { now, endAt, extCount, l1Changed } = input;
  const remaining = endAt.getTime() - now.getTime();
  const due = l1Changed && remaining > 0 && remaining < EXTENSION_WINDOW_MS && extCount < MAX_EXTENSIONS;
  if (!due) return { endAt: new Date(endAt.getTime()), extCount };
  return { endAt: new Date(endAt.getTime() + EXTENSION_MS), extCount: extCount + 1 };
}

/** AR-8 / AR-16: final state at close. Best equal to reserve is awarded. */
export function resolveEndState(input: {
  bestPaise: Paise | null;
  reservePaise: Paise | null;
}): 'no_bids' | 'reserve_not_met' | 'awarded' {
  if (input.bestPaise === null) return 'no_bids';
  if (input.reservePaise !== null && input.bestPaise > input.reservePaise) return 'reserve_not_met';
  return 'awarded';
}

/** FR-60/FR-61: the only state name a seller may see. Never reveals whether a reserve exists. */
export function sellerVisibleState(state: AuctionState): SellerAuctionState {
  return state === 'no_bids' || state === 'reserve_not_met' ? 'closed_no_winner' : state;
}

/** PRD 3.4 override eligibility; first failing rule or null if allowed. */
export function checkOverride(input: Parameters<Rules['checkOverride']>[0]): OverrideDenial | null {
  if (input.state !== 'awarded') return 'not_awarded';
  if (input.overridden) return 'already_overridden';
  if (input.now.getTime() >= input.deadline.getTime()) return 'window_closed';
  if ([...input.reason.trim()].length < MIN_OVERRIDE_REASON_LENGTH) return 'reason_too_short';
  if (input.targetId === input.currentWinnerId) return 'same_winner';
  if (!input.targetApproved) return 'not_approved';
  if (input.targetBestPaise === null) return 'no_bid';
  if (input.reservePaise !== null && input.targetBestPaise > input.reservePaise) return 'above_reserve';
  return null;
}

export const rules: Rules = {
  validateBid,
  nextValidBid,
  isUnusualBid,
  rankStandings,
  applyExtension,
  resolveEndState,
  checkOverride,
};
