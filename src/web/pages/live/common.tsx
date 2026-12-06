// Pieces shared by both live rooms. Output is escaped by React only (SEC-044).
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { formatINR } from '../../../shared/money.ts';
import type { Snapshot } from '../../../shared/types.ts';
import type { RoomState } from '../../socket.ts';
import { errorMessage, formatIST, stateLabel } from '../setup/format.ts';
import { formatDuration, isOpen, remainingMs } from './format.ts';

export const money = (paise: number | null) => (paise === null ? 'None' : formatINR(paise));

export function ConnectionBanner({ room }: { room: RoomState }) {
  if (room.error) return <p role="alert" className="error">{errorMessage(room.error)}</p>;
  if (room.live) return <p role="status">Connected. Updates are live.</p>;
  if (!room.snapshot) return <p role="status">Connecting...</p>;
  return (
    <p role="alert" className="banner">
      Disconnected or catching up. The figures below may be out of date and actions are disabled.
    </p>
  );
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** Counts down on server time; the server alone decides when the auction ends (AR-10). */
function Countdown({ snapshot, offset }: { snapshot: Snapshot; offset: number }) {
  const now = useNow();
  if (!isOpen(snapshot.state)) return null;
  const scheduled = snapshot.state === 'scheduled';
  const left = remainingMs(scheduled ? snapshot.startAt : snapshot.endAt, offset, now);
  if (left === 0) return <p className="countdown">{scheduled ? 'Starting...' : 'Closing...'}</p>;
  return (
    <p className="countdown">
      {scheduled ? 'Starts in' : 'Time left'}: <strong>{formatDuration(left)}</strong>
    </p>
  );
}

export function Summary({ snapshot, offset }: { snapshot: Snapshot; offset: number }) {
  return (
    <>
      <h1>{snapshot.product}</h1>
      <p>
        <strong className="badge">{stateLabel(snapshot.state)}</strong> | {snapshot.qty} {snapshot.unit} | {formatIST(snapshot.startAt)}{' '}
        to {formatIST(snapshot.endAt)}
        <br />
        Delivery: {snapshot.deliveryTerms}
        <br />
        Prices are per unit, delivered, excluding tax.
      </p>
      <Countdown snapshot={snapshot} offset={offset} />
      {snapshot.extCount > 0 && (
        <p role="status">
          Time extended {snapshot.extCount} {snapshot.extCount === 1 ? 'time' : 'times'}: a new lowest price arrived
          near the end.
        </p>
      )}
      {snapshot.state === 'cancelled' && (
        <p role="alert" className="notice">
          Auction cancelled. Reason: {snapshot.cancelReason}
        </p>
      )}
    </>
  );
}

export function Ended({ snapshot, role }: { snapshot: Snapshot; role: 'buyer' | 'seller' }) {
  if (isOpen(snapshot.state) || snapshot.state === 'draft') return null;
  return (
    <p role="status">
      This auction is no longer open for bids.{' '}
      <Link to={`/${role}/auctions/${encodeURIComponent(snapshot.id)}/result`}>View result</Link>
    </p>
  );
}
