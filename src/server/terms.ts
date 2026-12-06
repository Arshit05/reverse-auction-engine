// Versioned rules + PLACEHOLDER terms (FR-25, FR-30, PRD section 5). Not legal advice: legal review before real use.
// Single source of the text sellers accept. Never edit a published version: add a new one, keep the old ones
// (past acceptances refer to them by version and hash), and pin its hash in tests/unit/terms.test.ts.
import { createHash } from 'node:crypto';
import type { TermsDocument } from '../shared/types.ts';

// New auctions record this version; sellers must accept the auction's version before their first bid.
export const CURRENT_TC_VERSION = 'v0-placeholder';

const DOCUMENTS = new Map<string, Omit<TermsDocument, 'version'>>([
  ['v0-placeholder', {
    notice: 'PLACEHOLDER, NOT LEGAL ADVICE',
    rules: [
      'Price goes down. No bid may be above the ceiling price. Prices are per unit, delivered, excluding tax.',
      'Each new bid must be below your own last bid by at least the minimum step.',
      'To take the lowest price you must beat it by at least the minimum step. A bid equal to the lowest price is rejected. Equal prices rank by which the server received first.',
      'A change of lowest price in the last 2 minutes adds 2 minutes, at most 10 times. Server time alone decides.',
      'A bid more than 10% below the lowest price needs a second confirmation.',
      'Bids cannot be withdrawn.',
      'The buyer may set a confidential reserve price. If the best bid is above it, there is no winner.',
      'The buyer may cancel before the end, with a written reason that invited sellers can see.',
      'At close the lowest valid bid wins automatically, subject to the reserve.',
      'For 24 hours after close the buyer may select another bidder instead, once, with a recorded reason.',
    ],
    terms: [
      'Each accepted bid is a binding offer.',
      'At close the lowest valid bid is awarded automatically.',
      'That award is CONDITIONAL for 24 hours, during which the buyer may select another bidder with a recorded reason.',
      "Every bidder's lowest bid stays open for those 24 hours.",
      'A displaced seller is released and has no claim.',
      'If the buyer cancels before close, all bids are released.',
    ],
  }],
]);

export function termsDocument(version: string): TermsDocument | null {
  const text = DOCUMENTS.get(version);
  return text ? { version, ...text } : null;
}

/** SHA-256 hex of the served document's JSON; stored with the acceptance audit event (SEC-021). */
export function termsHash(document: TermsDocument): string {
  return createHash('sha256').update(JSON.stringify(document), 'utf8').digest('hex');
}
