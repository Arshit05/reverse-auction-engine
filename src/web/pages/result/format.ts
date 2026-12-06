// Pure text helpers for the result pages (T12). Messages are fixed text, never server strings (SEC-044).
import type { ApiError, SellerResult } from '../../../shared/types.ts';

const conflictMessages = new Map<string, string>([
  ['not_awarded', 'This auction has no award that can be changed.'],
  ['already_overridden', 'The award has already been changed once. It cannot be changed again.'],
  ['window_closed', 'The 24 hour window to change the award has ended.'],
  ['same_winner', 'That seller already holds the award. Choose a different seller.'],
  ['not_approved', 'That seller is not approved by you, so cannot be awarded.'],
  ['no_bid', 'That seller did not place a bid.'],
  ['above_reserve', 'That seller\'s best price is above your reserve price.'],
  ['no_result_yet', 'The auction has not ended yet, so there is no result.'],
]);

/** Message for a failed override or result call. Falls back to a generic line for unknown codes. */
export function overrideErrorMessage(error: ApiError): string {
  const fields = new Map(Object.entries(error.fields ?? {}));
  for (const code of [fields.get('sellerId'), fields.get('form')]) {
    const message = code ? conflictMessages.get(code) : undefined;
    if (message) return message;
  }
  if (error.error === 'invalid_input') return 'Give a reason of at least 10 characters, and choose a seller.';
  if (error.error === 'conflict') return 'This is not possible in the current state. Reload the page and check.';
  if (error.error === 'forbidden' || error.error === 'not_found') return 'This result is not available to you.';
  if (error.error === 'unauthenticated') return 'Please log in again.';
  if (error.error === 'service_unavailable') return 'The service is unreachable. Try again.';
  return 'Something went wrong. Try again.';
}

export function noResultMessage(error: ApiError): string | null {
  return error.fields?.form === 'no_result_yet' ? conflictMessages.get('no_result_yet')! : null;
}

/** Headline for the seller; the words carry the outcome, not colour. */
export function sellerHeadline(result: SellerResult): string {
  switch (result.outcome) {
    case 'won':
      return 'You won this auction.';
    case 'not_won':
      return result.changedAt ? 'Not won: the buyer changed the award.' : 'Not won.';
    case 'cancelled':
      return 'This auction was cancelled.';
    case 'no_winner':
      return 'Closed, no winner.';
  }
}
