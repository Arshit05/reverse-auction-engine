// Buyer live room: prices, ranking, supplier approvals and cancel (FR-07, FR-17, FR-62).
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { formatINR } from '../../../shared/money.ts';
import { cancelSchema, rejectSellerSchema } from '../../../shared/schemas.ts';
import type { AuctionList, BuyerSellerRow, BuyerSnapshot } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { Button } from '../../components/Button.tsx';
import { Notice } from '../../components/Notice.tsx';
import { errorMessage } from '../setup/format.ts';
import { RequestsPanel, WaitingBanner } from '../setup/listed.tsx';
import { errorCode, FormError, SignedIn, useLoad } from '../setup/ui.tsx';
import { AuctionFacts, ConnectionBanner, Ended, money, Stat, Summary } from './common.tsx';
import { allBidText, isOpen } from './format.ts';
import { useRoom } from './useRoom.ts';

const REASON_HINT = 'Write a reason of 10 to 500 characters.';

export function BuyerRoom() {
  const { auctionId = '' } = useParams();
  return (
    <SignedIn role="buyer">
      <p className="back-link">
        <Link to="/buyer">Back to my auctions</Link>
      </p>
      <Room key={auctionId} auctionId={auctionId} />
    </SignedIn>
  );
}

function Room({ auctionId }: { auctionId: string }) {
  const room = useRoom(auctionId);
  const snapshot = room.snapshot?.view === 'buyer' ? room.snapshot : null;
  // Snapshots do not carry visibility; it is fixed after publish, so the list is read once.
  const list = useLoad<AuctionList>('/auctions');
  const listed =
    list.data?.view === 'buyer' && list.data.auctions.some((a) => a.id === auctionId && a.visibility === 'listed');
  return (
    <>
      <ConnectionBanner room={room} />
      {snapshot && (
        <>
          <Summary snapshot={snapshot} offset={room.clockOffsetMs} />
          <Ended snapshot={snapshot} role="buyer" />
          {snapshot.state === 'waiting' && <WaitingBanner auctionId={snapshot.id} onDone={room.refresh} />}
          {listed && (
            <RequestsPanel
              auctionId={snapshot.id}
              state={snapshot.state}
              approvedCount={snapshot.approvedCount}
              live={room.live}
              onDecided={room.refresh}
            />
          )}
          <Prices snapshot={snapshot} />
          <Sellers snapshot={snapshot} listed={listed} live={room.live} refresh={room.refresh} />
          <AuctionFacts snapshot={snapshot} />
          {(isOpen(snapshot.state) || snapshot.state === 'draft' || snapshot.state === 'waiting') && (
            <Cancel auctionId={snapshot.id} live={room.live} refresh={room.refresh} />
          )}
        </>
      )}
    </>
  );
}

function Prices({ snapshot }: { snapshot: BuyerSnapshot }) {
  const none = snapshot.l1Paise === null;
  return (
    <section className="live-stats live-stats--buyer">
      <h2>Prices</h2>
      {none && <p>No bids yet.</p>}
      <dl className="live-stats__grid">
        <Stat label="Best price" className={none ? 'live-stat--hero live-stat--empty' : 'live-stat--hero'}>
          {money(snapshot.l1Paise)}
        </Stat>
        <Stat label="Savings against ceiling" className="live-stat--wide">
          {snapshot.savingsPaise === null
            ? 'None'
            : `${formatINR(snapshot.savingsPaise)} per ${snapshot.unit}; ${formatINR(
                BigInt(snapshot.savingsPaise) * BigInt(snapshot.qty),
              )} total`}
        </Stat>
        <Stat label="Ceiling / minimum step">
          {formatINR(snapshot.ceilingPaise)} / {formatINR(snapshot.stepPaise)}
        </Stat>
        <Stat label="Reserve (hidden from sellers)">{money(snapshot.reservePaise)}</Stat>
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

function Sellers({ snapshot, listed, live, refresh }: { snapshot: BuyerSnapshot; listed: boolean } & Actions) {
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
          <table className="ranking">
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
                <tr key={s.invitationId} className={s.rank === 1 ? 'row--lead' : undefined}>
                  <td>{s.rank}</td>
                  <td>
                    {s.companyName}
                    {s.viaRequest && <span className="hint"> Approved (request)</span>}
                  </td>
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
          <p>{allBidText(joined.length, listed)}</p>
        ) : (
          <ul>
            {noBid.map((s) => (
              <li key={s.invitationId}>
                {s.companyName} ({s.viaRequest ? 'Approved (request)' : statusLabels.get(s.status)})
              </li>
            ))}
            {notJoined > 0 && <li>Invited, not joined: {notJoined}</li>}
          </ul>
        )}
      </section>
      <section>
        <h2>Supplier approvals</h2>
        <p>Approved: {snapshot.approvedCount}</p>
        {!listed && open && snapshot.approvedCount < 3 && (
          <Notice tone="warning" role="status">
            <p>Warning: fewer than 3 approved sellers.</p>
          </Notice>
        )}
        {listed && snapshot.state === 'scheduled' && snapshot.approvedCount < 2 && (
          <Notice tone="warning" role="status">
            <p>At least 2 approved sellers are needed by the start time.</p>
          </Notice>
        )}
        <p className="hint">GSTIN is checked for format only. Check each supplier yourself. Approval cannot be revoked.</p>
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
      <div className="actions">
        <Button type="button" disabled={disabled} onClick={() => void action.run(`${base}/approve`)}>
          Approve {seller.companyName}
        </Button>
      </div>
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
          <Button variant="danger" disabled={disabled}>
            Reject {seller.companyName}
          </Button>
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
    <section className="danger-zone">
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
        {!confirming && (
          <Button variant="danger" disabled={!live || action.busy}>
            Cancel auction
          </Button>
        )}
      </form>
      {confirming && (
        <Notice tone="danger">
          <p>Cancelling is final: there will be no winner and all bids are released.</p>
          <div className="actions">
            <Button
              type="button"
              variant="danger"
              disabled={!live || action.busy}
              onClick={() => void action.run(`/auctions/${encodeURIComponent(auctionId)}/cancel`, { reason })}
            >
              Yes, cancel the auction
            </Button>
            <Button type="button" variant="secondary" onClick={() => setConfirming(false)}>
              Keep it
            </Button>
          </div>
        </Notice>
      )}
      <FormError message={action.error} />
    </section>
  );
}
