// Seller live room (FR-06, FR-09..FR-11, FR-20m, FR-25). Shows only what the server sends this seller.
import { useRef, useState, useEffect } from 'react';
import { Link, useParams } from 'react-router';
import { formatINR, paiseToDecimal, parsePaise } from '../../../shared/money.ts';
import type { SellerSnapshot, TermsDocument } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { Button } from '../../components/Button.tsx';
import { Notice } from '../../components/Notice.tsx';
import { errorMessage } from '../setup/format.ts';
import { errorCode, FormError, SignedIn } from '../setup/ui.tsx';
import { createBidder, type BidResult } from './bidding.ts';
import { AuctionFacts, ConnectionBanner, Ended, money, Stat, Summary } from './common.tsx';
import { hasEnded, isOpen, rejectMessage, takesRulesAcceptance, timeIST } from './format.ts';
import { RulesAndTerms, useTerms } from './terms.tsx';
import { useRoom } from './useRoom.ts';

export function SellerRoom() {
  const { auctionId = '' } = useParams();
  return (
    <SignedIn role="seller">
      <p className="back-link">
        <Link to="/seller">Back to my invitations</Link>
      </p>
      <Room key={auctionId} auctionId={auctionId} />
    </SignedIn>
  );
}

function Room({ auctionId }: { auctionId: string }) {
  const room = useRoom(auctionId);
  const { snapshot } = room;
  return (
    <>
      <ConnectionBanner room={room} />
      {snapshot && <Summary snapshot={snapshot} offset={room.clockOffsetMs} />}
      {snapshot && <Ended snapshot={snapshot} role="seller" />}
      {snapshot?.view === 'seller_restricted' && (
        <>
          {snapshot.approvalStatus === 'pending' ? (
            <Notice tone="warning" role="status">
              <p>Awaiting approval. You can bid, and see live prices, once the buyer approves your company details.</p>
            </Notice>
          ) : (
            <Notice tone="danger" role="alert">
              <p>
                The buyer rejected your details. Reason: {snapshot.rejectReason}{' '}
                <Link to={`/seller/profile/${encodeURIComponent(snapshot.buyerId)}`}>Correct and resubmit</Link>
              </p>
            </Notice>
          )}
          <details className="live-details">
            <summary>Read the rules and terms</summary>
            <RestrictedTerms auctionId={snapshot.id} />
          </details>
          <AuctionFacts snapshot={snapshot} />
        </>
      )}
      {snapshot?.view === 'seller' && (
        <Approved snapshot={snapshot} live={room.live} sendBid={room.sendBid} refresh={room.refresh} />
      )}
    </>
  );
}

type RoomApi = ReturnType<typeof useRoom>;

function Approved({ snapshot, live, sendBid, refresh }: {
  snapshot: SellerSnapshot; live: boolean; sendBid: RoomApi['sendBid']; refresh: RoomApi['refresh'];
}) {
  const open = isOpen(snapshot.state);
  const terms = useTerms(snapshot.id);
  const needsRules = takesRulesAcceptance(snapshot.state) && !snapshot.rulesAccepted;
  return (
    <>
      {snapshot.state === 'waiting' && (
        <Notice tone="warning" role="status">
          <p>Waiting for a new start time. The buyer will choose it. Bidding opens when the auction starts.</p>
        </Notice>
      )}
      <div className={needsRules ? 'live-layout live-layout--accept' : 'live-layout'}>
        {/* The bid form comes first in the page order, so it is first on a phone; wide screens put it beside the prices. */}
        {needsRules && <AcceptRules snapshot={snapshot} terms={terms} live={live} refresh={refresh} />}
        {/* Stays mounted after the close so the last bid's outcome remains visible. */}
        {snapshot.rulesAccepted && <BidPanel snapshot={snapshot} live={live} sendBid={sendBid} />}
        {open && <Prices snapshot={snapshot} />}
        {hasEnded(snapshot.state) && (
          <section className="live-stats">
            <h2>Your final bid</h2>
            {snapshot.ownBestPaise === null ? (
              <p>You placed no bid.</p>
            ) : (
              <p className="final-bid">
                Your best bid: {money(snapshot.ownBestPaise)}.
                {snapshot.state !== 'closed_no_winner' && snapshot.state !== 'cancelled' &&
                  ` Your final rank: ${snapshot.ownRank ?? 'Not ranked'}.`}
              </p>
            )}
          </section>
        )}
        {open && (
          <section className="live-feed">
            <h2>Recent bids</h2>
            {snapshot.feed.length === 0 ? (
              <p>No bids yet.</p>
            ) : (
              <ul className="feed-list">
                {snapshot.feed.map((entry, i) => (
                  <li key={`${entry.at}-${i}`}>
                    {formatINR(entry.amountPaise)} at {timeIST(entry.at)}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
      {snapshot.rulesAccepted && (
        <details className="live-details">
          <summary>Rules and terms you accepted</summary>
          <TermsText terms={terms} />
        </details>
      )}
      <AuctionFacts snapshot={snapshot} />
    </>
  );
}

/** L1 and own rank are the largest figures on the page. Seller data only: no other identities, ranks or reserve. */
function Prices({ snapshot }: { snapshot: SellerSnapshot }) {
  const rank = snapshot.ownRank;
  const none = snapshot.l1Paise === null;
  const rankClass = rank === null ? '' : rank === 1 ? ' live-stat--lead' : ' live-stat--behind';
  return (
    <section className="live-stats">
      <h2>Prices</h2>
      {none && <p>No bids yet.</p>}
      <dl className="live-stats__grid">
        <Stat label="Lowest price (L1)" className={none ? 'live-stat--hero live-stat--empty' : 'live-stat--hero'}>
          {money(snapshot.l1Paise)}
        </Stat>
        <Stat
          label="Your rank"
          valueClass="rank"
          className={`live-stat--rank${rankClass}${rank === null ? ' live-stat--empty' : ''}`}
          tag={rank === 1 ? 'You hold the lowest price' : undefined}
        >
          {rank ?? 'Not ranked'}
        </Stat>
        <Stat label="Your best bid">{money(snapshot.ownBestPaise)}</Stat>
        <Stat label="Gap to L1">{money(snapshot.gapPaise)}</Stat>
        <Stat label="Ceiling / minimum step" className="live-stat--wide">
          {formatINR(snapshot.ceilingPaise)} / {formatINR(snapshot.stepPaise)}
        </Stat>
      </dl>
      {rank !== null && rank > 1 && (
        <Notice tone="warning" role="status">
          <p>You have been outbid. Your rank is {rank}.</p>
        </Notice>
      )}
    </section>
  );
}

type Terms = ReturnType<typeof useTerms>;

function RestrictedTerms({ auctionId }: { auctionId: string }) {
  return <TermsText terms={useTerms(auctionId)} />;
}

function TermsText({ terms }: { terms: Terms }) {
  if (terms === null) return <p role="status">Loading the rules and terms.</p>;
  if (terms === 'error') {
    return (
      <Notice tone="danger" role="alert">
        <p>The terms for this auction cannot be shown. Reload the page; do not bid until you have read them.</p>
      </Notice>
    );
  }
  return <RulesAndTerms doc={terms} />;
}

function AcceptRules({ snapshot, terms, live, refresh }: {
  snapshot: SellerSnapshot; terms: Terms; live: boolean; refresh: () => void;
}) {
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const doc: TermsDocument | null = terms === 'error' ? null : terms;

  async function accept(tcVersion: string) {
    setBusy(true);
    setError('');
    try {
      await api('POST', `/auctions/${encodeURIComponent(snapshot.id)}/accept-rules`, {
        tcVersion,
      });
      refresh();
    } catch (e) {
      setError(errorMessage(errorCode(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="live-accept">
      <h2>Before your first bid</h2>
      {!doc ? (
        <TermsText terms={terms} />
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void accept(doc.version);
          }}
        >
          <RulesAndTerms doc={doc} />
          <p>
            <label className="check-row">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} /> I have read and
              accept the rules and terms ({doc.version})
            </label>
          </p>
          <Button disabled={!agreed || !live || busy}>Accept</Button>
          <FormError message={error} />
        </form>
      )}
    </section>
  );
}

function BidPanel({ snapshot, live, sendBid }: { snapshot: SellerSnapshot; live: boolean; sendBid: RoomApi['sendBid'] }) {
  const [amount, setAmount] = useState('');
  const [result, setResult] = useState<BidResult | null>(null);
  const [sending, setSending] = useState<number | null>(null);
  const [invalid, setInvalid] = useState('');
  const send = useRef(sendBid);
  useEffect(() => {
    send.current = sendBid;
  }, [sendBid]);
  const [bidder] = useState(() =>
    createBidder({ auctionId: snapshot.id, send: (p) => send.current(p), newId: () => crypto.randomUUID() }),
  );

  const canBid = live && snapshot.state === 'live';
  const typed = parsePaise(amount.trim());
  const next = snapshot.nextValidPaise;
  const locked = !canBid || sending !== null || result?.kind === 'confirm';

  async function submit(paise: number, confirmed: boolean) {
    if (!canBid || sending !== null) return;
    setInvalid('');
    setResult(null);
    setSending(paise);
    const outcome = await bidder(paise, confirmed);
    if (outcome.kind === 'busy') return;
    setSending(null);
    setResult(outcome);
    if (outcome.kind === 'accepted') setAmount('');
    if (outcome.kind === 'rejected' && outcome.nextValidPaise !== null) {
      setAmount(paiseToDecimal(outcome.nextValidPaise));
    }
  }

  // After the close the panel only keeps the last bid's outcome on screen; with none, there is nothing to show.
  if (!isOpen(snapshot.state) && sending === null && result === null) return null;

  return (
    <section className="live-bid">
      <h2>Your bid</h2>
      {isOpen(snapshot.state) && (
        <>
          {snapshot.state === 'scheduled' && <p className="hint">Bidding opens when the auction starts.</p>}
          <form
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (locked) return;
              if (typed === null) {
                setInvalid('Enter an amount above 0 in rupees, with at most 2 decimals.');
                return;
              }
              void submit(typed, false);
            }}
          >
            <div className="field">
              <label htmlFor="bid-amount">Price per {snapshot.unit} (INR)</label>
              <input
                id="bid-amount"
                inputMode="decimal"
                autoComplete="off"
                className="bid-input"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
              {typed !== null && (
                <span className="hint">
                  {formatINR(typed)} per {snapshot.unit}; order total {formatINR(BigInt(typed) * BigInt(snapshot.qty))}
                </span>
              )}
            </div>
            <FormError message={invalid} />
            <div className="actions">
              <Button disabled={locked}>Place bid</Button>
              {next !== null && (
                <Button type="button" variant="secondary" disabled={locked} onClick={() => void submit(next, false)}>
                  Bid next valid price {formatINR(next)}
                </Button>
              )}
            </div>
          </form>
          {next === null && <p className="hint">No lower valid bid is possible for you.</p>}
        </>
      )}
      {sending !== null && (
        <p role="status" className="bid-note">
          Sending bid of {formatINR(sending)}... not yet accepted.
        </p>
      )}
      {result?.kind === 'confirm' && (
        <div role="alertdialog" aria-labelledby="confirm-text" className="notice notice--warning bid-confirm">
          <p id="confirm-text">
            {formatINR(result.amountPaise)} is more than 10% below the lowest price. Order total{' '}
            {formatINR(BigInt(result.amountPaise) * BigInt(snapshot.qty))}. Bids cannot be withdrawn. It has NOT been
            placed. Place it?
          </p>
          {/* Focus starts on the safe choice, so a repeated Enter key cannot confirm. */}
          <div className="actions">
            <Button type="button" autoFocus onClick={() => setResult(null)}>
              Do not bid
            </Button>
            <Button type="button" variant="secondary" disabled={!canBid} onClick={() => void submit(result.amountPaise, true)}>
              Confirm bid of {formatINR(result.amountPaise)}
            </Button>
          </div>
        </div>
      )}
      {result?.kind === 'accepted' && (
        <Notice tone="info" role="status" className="notice--success">
          <p>
            &#10003; Bid accepted: {formatINR(result.amountPaise)} at {timeIST(result.serverTime)}
          </p>
        </Notice>
      )}
      {result?.kind === 'rejected' && (
        <Notice tone="danger" role="alert">
          <p>
            Bid of {formatINR(result.amountPaise)} rejected. {rejectMessage(result.reason)}
            {result.nextValidPaise !== null && ` Next valid price: ${formatINR(result.nextValidPaise)}.`}
          </p>
        </Notice>
      )}
      {result?.kind === 'unknown' && (
        <Notice tone="danger" role="alert">
          <p>
            No reply for your bid of {formatINR(result.amountPaise)}, so it is not known whether it was recorded. When
            connected, check &quot;Your best bid&quot;. Sending the same amount again will not place it twice.
          </p>
        </Notice>
      )}
    </section>
  );
}
