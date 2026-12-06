// Seller live room (FR-06, FR-09..FR-11, FR-20m, FR-25). Shows only what the server sends this seller.
import { useRef, useState, useEffect } from 'react';
import { Link, useParams } from 'react-router';
import { formatINR, paiseToDecimal, parsePaise } from '../../../shared/money.ts';
import type { SellerSnapshot, TermsDocument } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { errorMessage } from '../setup/format.ts';
import { errorCode, FormError, SignedIn } from '../setup/ui.tsx';
import { createBidder, type BidResult } from './bidding.ts';
import { ConnectionBanner, Ended, money, Summary } from './common.tsx';
import { isOpen, rejectMessage, timeIST } from './format.ts';
import { RulesAndTerms, useTerms } from './terms.tsx';
import { useRoom } from './useRoom.ts';

export function SellerRoom() {
  const { auctionId = '' } = useParams();
  return (
    <SignedIn role="seller">
      <p>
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
            <p role="status" className="notice">
              Awaiting approval. You can bid, and see live prices, once the buyer approves your company details.
            </p>
          ) : (
            <p role="alert" className="notice">
              The buyer rejected your details. Reason: {snapshot.rejectReason}{' '}
              <Link to={`/seller/profile/${encodeURIComponent(snapshot.buyerId)}`}>Correct and resubmit</Link>
            </p>
          )}
          <details>
            <summary>Read the rules and terms</summary>
            <RestrictedTerms auctionId={snapshot.id} />
          </details>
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
  return (
    <>
      {open && (
        <section>
          <h2>Prices</h2>
          {snapshot.l1Paise === null && <p>No bids yet.</p>}
          <dl>
            <dt>Lowest price (L1)</dt>
            <dd>{money(snapshot.l1Paise)}</dd>
            <dt>Your best bid</dt>
            <dd>{money(snapshot.ownBestPaise)}</dd>
            <dt>Your rank</dt>
            <dd className="rank">{snapshot.ownRank ?? 'Not ranked'}</dd>
            <dt>Gap to L1</dt>
            <dd>{money(snapshot.gapPaise)}</dd>
            <dt>Ceiling / minimum step</dt>
            <dd>
              {formatINR(snapshot.ceilingPaise)} / {formatINR(snapshot.stepPaise)}
            </dd>
          </dl>
          {snapshot.ownRank !== null && snapshot.ownRank > 1 && (
            <p role="status">You have been outbid. Your rank is {snapshot.ownRank}.</p>
          )}
        </section>
      )}
      {!open && snapshot.state !== 'draft' && (
        <section>
          <h2>Your final bid</h2>
          {snapshot.ownBestPaise === null ? (
            <p>You placed no bid.</p>
          ) : (
            <p>
              Your best bid: {money(snapshot.ownBestPaise)}.
              {snapshot.state !== 'closed_no_winner' && snapshot.state !== 'cancelled' &&
                ` Your final rank: ${snapshot.ownRank ?? 'Not ranked'}.`}
            </p>
          )}
        </section>
      )}
      {open && !snapshot.rulesAccepted && <AcceptRules snapshot={snapshot} terms={terms} live={live} refresh={refresh} />}
      {/* Stays mounted after the close so the last bid's outcome remains visible. */}
      {snapshot.rulesAccepted && <BidPanel snapshot={snapshot} live={live} sendBid={sendBid} />}
      {open && (
        <section>
          <h2>Recent bids</h2>
          {snapshot.feed.length === 0 ? (
            <p>No bids yet.</p>
          ) : (
            <ul>
              {snapshot.feed.map((entry, i) => (
                <li key={`${entry.at}-${i}`}>
                  {formatINR(entry.amountPaise)} at {timeIST(entry.at)}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {snapshot.rulesAccepted && (
        <details>
          <summary>Rules and terms you accepted</summary>
          <TermsText terms={terms} />
        </details>
      )}
    </>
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
      <p role="alert" className="error">
        The terms for this auction cannot be shown. Reload the page; do not bid until you have read them.
      </p>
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
    <section>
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
            <label>
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} /> I have read and
              accept the rules and terms ({doc.version})
            </label>
          </p>
          <button disabled={!agreed || !live || busy}>Accept</button>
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

  return (
    <section>
      <h2>Your bid</h2>
      {isOpen(snapshot.state) && (
        <>
          {snapshot.state === 'scheduled' && <p>Bidding opens when the auction starts.</p>}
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
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
              {typed !== null && (
                <span>
                  {formatINR(typed)} per {snapshot.unit}; order total {formatINR(BigInt(typed) * BigInt(snapshot.qty))}
                </span>
              )}
            </div>
            <FormError message={invalid} />
            <button disabled={locked}>Place bid</button>{' '}
            {next !== null && (
              <button type="button" disabled={locked} onClick={() => void submit(next, false)}>
                Bid next valid price {formatINR(next)}
              </button>
            )}
          </form>
          {next === null && <p>No lower valid bid is possible for you.</p>}
        </>
      )}
      {sending !== null && <p role="status">Sending bid of {formatINR(sending)}... not yet accepted.</p>}
      {result?.kind === 'confirm' && (
        <div role="alertdialog" aria-labelledby="confirm-text" className="notice">
          <p id="confirm-text">
            {formatINR(result.amountPaise)} is more than 10% below the lowest price. Order total{' '}
            {formatINR(BigInt(result.amountPaise) * BigInt(snapshot.qty))}. Bids cannot be withdrawn. It has NOT been
            placed. Place it?
          </p>
          {/* Focus starts on the safe choice, so a repeated Enter key cannot confirm. */}
          <button type="button" autoFocus onClick={() => setResult(null)}>
            Do not bid
          </button>{' '}
          <button type="button" disabled={!canBid} onClick={() => void submit(result.amountPaise, true)}>
            Confirm bid of {formatINR(result.amountPaise)}
          </button>
        </div>
      )}
      {result?.kind === 'accepted' && (
        <p role="status">
          &#10003; Bid accepted: {formatINR(result.amountPaise)} at {timeIST(result.serverTime)}
        </p>
      )}
      {result?.kind === 'rejected' && (
        <p role="alert" className="error">
          Bid of {formatINR(result.amountPaise)} rejected. {rejectMessage(result.reason)}
          {result.nextValidPaise !== null && ` Next valid price: ${formatINR(result.nextValidPaise)}.`}
        </p>
      )}
      {result?.kind === 'unknown' && (
        <p role="alert" className="error">
          No reply for your bid of {formatINR(result.amountPaise)}, so it is not known whether it was recorded. When
          connected, check &quot;Your best bid&quot;. Sending the same amount again will not place it twice.
        </p>
      )}
    </section>
  );
}
