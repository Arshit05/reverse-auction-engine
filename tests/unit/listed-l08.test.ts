// L08: regressions for the rev 9 gate defects that are pure logic or static markup (R9-1, 3, 7, 9); R9-8 focus is checked in the browser harness.
import { describe, expect, it } from 'vitest';
import { isSignedOutPage } from '../../src/web/components/nav.ts';
import { allBidText, hasEnded, takesRulesAcceptance } from '../../src/web/pages/live/format.ts';
import { requestsReloadKey } from '../../src/web/pages/setup/listed-format.ts';

describe('rev 9 gate fixes (L08)', () => {
  it('R9-1: the requests list is refetched for requests, approvals and state, which bids do not change', () => {
    const key = requestsReloadKey('live', 2, 'n1');
    expect(requestsReloadKey('live', 2, 'n1')).toBe(key);
    expect(requestsReloadKey('live', 2, 'n2')).not.toBe(key);
    expect(requestsReloadKey('live', 3, 'n1')).not.toBe(key);
    expect(requestsReloadKey('waiting', 2, 'n1')).not.toBe(key);
  });

  it('R9-3: a waiting auction has not ended and takes rules acceptance', () => {
    expect([hasEnded('waiting'), takesRulesAcceptance('waiting')]).toEqual([false, true]);
    expect([hasEnded('scheduled'), hasEnded('live'), hasEnded('draft')]).toEqual([false, false, false]);
    expect([hasEnded('awarded'), hasEnded('cancelled'), hasEnded('closed_no_winner')]).toEqual([true, true, true]);
    expect(takesRulesAcceptance('cancelled')).toBe(false);
  });

  it('R9-7: the account (and its bell socket) is forgotten only on signed-out pages', () => {
    for (const path of ['/login', '/signup', '/invite/abc']) expect(isSignedOutPage(path)).toBe(true);
    for (const path of ['/', '/buyer', '/buyer/auctions/1/live', '/seller', '/seller/profile/1']) {
      expect(isSignedOutPage(path)).toBe(false);
    }
  });

  it('R9-9: an empty room does not claim that everyone has bid', () => {
    expect(allBidText(0, true)).toBe('No approved sellers yet.');
    expect(allBidText(0, false)).toBe('No sellers have joined yet.');
    expect(allBidText(2, false)).toBe('Everyone invited has bid.');
  });
});
