// Buyer live room: prices, ranking, supplier approvals and cancel (FR-07, FR-17, FR-62).
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { formatINR } from '../../../shared/money.ts';
import { cancelSchema, rejectSellerSchema } from '../../../shared/schemas.ts';
import type { BuyerSellerRow, BuyerSnapshot } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { errorMessage } from '../setup/format.ts';
import { errorCode, FormError, SignedIn } from '../setup/ui.tsx';
import { ConnectionBanner, Ended, money, Summary } from './common.tsx';
import { isOpen } from './format.ts';
import { useRoom } from './useRoom.ts';

const REASON_HINT = 'Write a reason of 10 to 500 characters.';

export function BuyerRoom() {
  const { auctionId = '' } = useParams();
  return (
    <SignedIn role="buyer">
      <p>
        <Link to="/buyer">Back to my auctions</Link>
      </p>
      <Room key={auctionId} auctionId={auctionId} />
    </SignedIn>
  );
}

function Room({ auctionId }: { auctionId: string }) {
  const room = useRoom(auctionId);
  const snapshot = room.snapshot?.view === 'buyer' ? room.snapshot : null;
  return (
    <>
      <ConnectionBanner room={room} />
      {snapshot && (
        <>
          <Summary snapshot={snapshot} offset={room.clockOffsetMs} />
          <Ended snapshot={snapshot} role="buyer" />
          <Prices snapshot={snapshot} />
          <Sellers snapshot={snapshot} live={room.live} refresh={room.refresh} />
          {(isOpen(snapshot.state) || snapshot.state === 'draft') && (
            <Cancel auctionId={snapshot.id} live={room.live} refresh={room.refresh} />
          )}
        </>
      )}
    </>
  );
}

function Prices({ snapshot }: { snapshot: BuyerSnapshot }) {
  return (
    <section>
      <h2>Prices</h2>
      {snapshot.l1Paise === null && <p>No bids yet.</p>}
      <dl>
        <dt>Best price</dt>
        <dd>{money(snapshot.l1Paise)}</dd>
        <dt>Savings against ceiling</dt>
        <dd>
          {snapshot.savingsPaise === null
            ? 'None'
            : `${formatINR(snapshot.savingsPaise)} per ${snapshot.unit}; ${formatINR(
                BigInt(snapshot.savingsPaise) * BigInt(snapshot.qty),
              )} total`}
        </dd>
        <dt>Ceiling / minimum step</dt>
        <dd>
          {formatINR(snapshot.ceilingPaise)} / {formatINR(snapshot.stepPaise)}
        </dd>
        <dt>Reserve (hidden from sellers)</dt>
        <dd>{money(snapshot.reservePaise)}</dd>
      </dl>
    </section>
  );
}

type Actions = { live: boolean; refresh: () => void };

function useAction(refresh: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(path: string, body?: unknown) {
    setBusy(true);
    setError('');
    try {
      await api('POST', path, body);
      refresh();
    } catch (e) {
      setError(errorMessage(errorCode(e)));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}

const statusLabels = new Map<BuyerSellerRow['status'], string>([
  ['invited', 'Invited, not joined'],
  ['pending', 'Pending approval'],
  ['approved', 'Approved'],
  ['rejected', 'Rejected'],
]);

function Sellers({ snapshot, live, refresh }: { snapshot: BuyerSnapshot } & Actions) {
  const joined = snapshot.sellers.filter((s) => s.sellerId !== null);
  const ranked = joined.filter((s) => s.rank !== null).sort((a, b) => a.rank! - b.rank!);
  const approvals = joined.filter((s) => s.status !== 'approved');
  const noBid = joined.filter((s) => s.rank === null);
  const notJoined = snapshot.sellers.length - joined.length;
  const open = isOpen(snapshot.state);
  return (
    <>
      <section>
        <h2>Ranking</h2>
        {ranked.length === 0 ? (
          <p>No bids yet.</p>
        ) : (
          <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Rank</th>
                <th>Company</th>
                <th>Best bid</th>
                <th>Contact</th>
              </tr>
            </thead>
            <tbody>
              {ranked.map((s) => (
                <tr key={s.invitationId}>
                  <td>{s.rank}</td>
                  <td>{s.companyName}</td>
                  <td>{money(s.bestPaise)}</td>
                  <td>
                    {s.contactName}, {s.contactPhone}, {s.email}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
        <h3>Not bid yet</h3>
        {noBid.length === 0 && notJoined === 0 ? (
          <p>Everyone invited has bid.</p>
        ) : (
          <ul>
            {noBid.map((s) => (
              <li key={s.invitationId}>
                {s.companyName} ({statusLabels.get(s.status)})
              </li>
            ))}
            {notJoined > 0 && <li>Invited, not joined: {notJoined}</li>}
          </ul>
        )}
      </section>
      <section>
        <h2>Supplier approvals</h2>
        <p>Approved: {snapshot.approvedCount}</p>
        {open && snapshot.approvedCount < 3 && <p role="status">Warning: fewer than 3 approved sellers.</p>}
        <p>GSTIN is checked for format only. Check each supplier yourself. Approval cannot be revoked.</p>
        {approvals.length === 0 && <p>Nothing waiting for a decision.</p>}
        {approvals.map((s) => (
          <Approval key={s.invitationId} auctionId={snapshot.id} seller={s} live={live} refresh={refresh} />
        ))}
      </section>
    </>
  );
}

function Approval({ auctionId, seller, live, refresh }: { auctionId: string; seller: BuyerSellerRow } & Actions) {
  const [reason, setReason] = useState('');
  const action = useAction(refresh);
  const base = `/auctions/${encodeURIComponent(auctionId)}/sellers/${encodeURIComponent(seller.sellerId!)}`;
  const id = `reason-${seller.invitationId}`;
  const disabled = !live || action.busy;
  return (
    <div className="notice">
      <p>
        <strong>{seller.companyName}</strong> ({statusLabels.get(seller.status)})
        <br />
        GSTIN: {seller.gstin}
        <br />
        {seller.contactName}, {seller.contactPhone}, {seller.email}
      </p>
      <button type="button" disabled={disabled} onClick={() => void action.run(`${base}/approve`)}>
        Approve {seller.companyName}
      </button>
      {seller.status === 'pending' && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!rejectSellerSchema.safeParse({ reason }).success) return action.setError(REASON_HINT);
            void action.run(`${base}/reject`, { reason });
          }}
        >
          <div className="field">
            <label htmlFor={id}>Reason for rejection (the seller sees it)</label>
            <input id={id} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </div>
          <button disabled={disabled}>Reject {seller.companyName}</button>
        </form>
      )}
      <FormError message={action.error} />
    </div>
  );
}

function Cancel({ auctionId, live, refresh }: { auctionId: string } & Actions) {
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const action = useAction(refresh);
  return (
    <section>
      <h2>Cancel auction</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!cancelSchema.safeParse({ reason }).success) return action.setError(REASON_HINT);
          action.setError('');
          setConfirming(true);
        }}
      >
        <div className="field">
          <label htmlFor="cancel-reason">Reason. All invited sellers see it: do not name sellers or prices.</label>
          <textarea
            id="cancel-reason"
            value={reason}
            maxLength={500}
            onChange={(e) => {
              setReason(e.target.value);
              setConfirming(false);
            }}
          />
        </div>
        {!confirming && <button disabled={!live || action.busy}>Cancel auction</button>}
      </form>
      {confirming && (
        <p>
          Cancelling is final: there will be no winner and all bids are released.{' '}
          <button
            type="button"
            disabled={!live || action.busy}
            onClick={() => void action.run(`/auctions/${encodeURIComponent(auctionId)}/cancel`, { reason })}
          >
            Yes, cancel the auction
          </button>{' '}
          <button type="button" onClick={() => setConfirming(false)}>
            Keep it
          </button>
        </p>
      )}
      <FormError message={action.error} />
    </section>
  );
}
