// Bid submission rules (FR-09..FR-11, AR-11). A bid is "accepted" only on the server's ack,
// which is sent after commit.
import { paiseToDecimal, type Paise } from '../../../shared/money.ts';
import type { PlaceBidInput } from '../../../shared/schemas.ts';
import type { BidOutcome, BidRejectReason, Id } from '../../../shared/types.ts';

export type BidResult =
  | { kind: 'accepted'; amountPaise: Paise; serverTime: string }
  | { kind: 'confirm'; amountPaise: Paise }
  | { kind: 'rejected'; reason: BidRejectReason; amountPaise: Paise; nextValidPaise: Paise | null }
  | { kind: 'unknown'; amountPaise: Paise }
  | { kind: 'busy' };

/** Rejections after which an earlier attempt with the same id may still be the one that counts. */
const KEEP_ID: readonly BidRejectReason[] = ['rate_limited', 'service_unavailable'];

export function createBidder(deps: {
  auctionId: Id;
  /** Resolves null when no reply arrived. Must not queue the bid for later delivery. */
  send: (payload: PlaceBidInput) => Promise<BidOutcome | null>;
  newId: () => string;
}) {
  let inFlight = false;
  // Set only while the outcome is not known, so a retry of the same amount cannot bid twice.
  let unresolved: { amountPaise: Paise; requestId: string } | null = null;

  return async function submit(amountPaise: Paise, confirmedUnusual: boolean): Promise<BidResult> {
    if (inFlight) return { kind: 'busy' };
    inFlight = true;
    // A confirmation is a new request: the server stored `needs_confirmation` under the old id.
    const requestId =
      !confirmedUnusual && unresolved?.amountPaise === amountPaise ? unresolved.requestId : deps.newId();
    unresolved = { amountPaise, requestId };
    try {
      const outcome = await deps.send({
        auctionId: deps.auctionId, amount: paiseToDecimal(amountPaise), requestId, confirmedUnusual,
      });
      if (!outcome) return { kind: 'unknown', amountPaise };
      if (outcome.accepted) {
        unresolved = null;
        return { kind: 'accepted', amountPaise: outcome.amountPaise, serverTime: outcome.serverTime };
      }
      const { reason, nextValidPaise } = outcome;
      if (!KEEP_ID.includes(reason)) unresolved = null;
      if (reason === 'needs_confirmation') return { kind: 'confirm', amountPaise };
      return { kind: 'rejected', reason, amountPaise, nextValidPaise };
    } catch {
      return { kind: 'unknown', amountPaise };
    } finally {
      inFlight = false;
    }
  };
}
