// Pieces shared by both live rooms. Output is escaped by React only (SEC-044).
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { formatINR } from '../../../shared/money.ts';
import type { Snapshot } from '../../../shared/types.ts';
import { stateTone } from '../../components/Badge.tsx';
import { Card } from '../../components/Card.tsx';
import { KeyFacts } from '../../components/KeyFacts.tsx';
import { Notice } from '../../components/Notice.tsx';
import { PageHeader } from '../../components/PageHeader.tsx';
import type { RoomState } from '../../socket.ts';
import { errorMessage, formatIST, stateLabel } from '../setup/format.ts';
import { formatDuration, isClosingSoon, isOpen, remainingMs } from './format.ts';

export const money = (paise: number | null) => (paise === null ? 'None' : formatINR(paise));

export function ConnectionBanner({ room }: { room: RoomState }) {
  if (room.error) return <p role="alert" className="error connection">{errorMessage(room.error)}</p>;
  if (room.live) return <p role="status" className="connection connection--ok">Connected. Updates are live.</p>;
  if (!room.snapshot) return <p role="status" className="connection">Connecting...</p>;
  return (
    <p role="alert" className="banner connection">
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
function Countdown({ scheduled, left }: { scheduled: boolean; left: number }) {
  if (left === 0) {
    return (
      <p className="countdown">
        <span className="countdown__value">{scheduled ? 'Starting...' : 'Closing...'}</span>
      </p>
    );
  }
  return (
    <p className="countdown">
      <span className="countdown__label">{scheduled ? 'Starts in' : 'Time left'}</span>{' '}
      <strong className="countdown__value">{formatDuration(left)}</strong>
    </p>
  );
}

/** State, in colour plus words, with the countdown. The status flag changes only on a state change, so it is not read every tick. */
function StateBanner({ snapshot, offset }: { snapshot: Snapshot; offset: number }) {
  const now = useNow();
  const open = isOpen(snapshot.state);
  const scheduled = snapshot.state === 'scheduled';
  const left = open ? remainingMs(scheduled ? snapshot.startAt : snapshot.endAt, offset, now) : null;
  const closing = isClosingSoon(snapshot.state, left);
  const tone = closing ? 'warning' : stateTone(snapshot.state);
  return (
    <div className={`state-banner state-banner--${tone}`}>
      <div className="state-banner__state">
        <span className="state-banner__label">{stateLabel(snapshot.state)}</span>
        <span role="status" className="state-banner__flag">
          {closing ? 'Closing soon' : ''}
        </span>
      </div>
      {left !== null && <Countdown scheduled={scheduled} left={left} />}
    </div>
  );
}

export function Summary({ snapshot, offset }: { snapshot: Snapshot; offset: number }) {
  return (
    <>
      <PageHeader title={snapshot.product} description="Prices are per unit, delivered, excluding tax." />
      <StateBanner snapshot={snapshot} offset={offset} />
      {snapshot.extCount > 0 && (
        <Notice tone="warning" role="status">
          <p>
            Time extended {snapshot.extCount} {snapshot.extCount === 1 ? 'time' : 'times'}: a new lowest price arrived
            near the end.
          </p>
        </Notice>
      )}
      {snapshot.state === 'cancelled' && (
        <Notice tone="danger" role="alert">
          <p>Auction cancelled. Reason: {snapshot.cancelReason}</p>
        </Notice>
      )}
    </>
  );
}

/** Quantity, window and delivery: needed, but secondary to price, rank and the bid form. */
export function AuctionFacts({ snapshot }: { snapshot: Snapshot }) {
  return (
    <Card className="live-facts">
      <h2>Auction details</h2>
      <KeyFacts
        facts={[
          { label: 'Quantity', value: `${snapshot.qty} ${snapshot.unit}` },
          { label: 'Starts', value: formatIST(snapshot.startAt) },
          { label: 'Ends', value: formatIST(snapshot.endAt) },
          { label: 'Delivery', value: snapshot.deliveryTerms },
        ]}
      />
    </Card>
  );
}

export function Ended({ snapshot, role }: { snapshot: Snapshot; role: 'buyer' | 'seller' }) {
  if (isOpen(snapshot.state) || snapshot.state === 'draft' || snapshot.state === 'waiting') return null;
  return (
    <Notice role="status">
      <p>
        This auction is no longer open for bids.{' '}
        <Link to={`/${role}/auctions/${encodeURIComponent(snapshot.id)}/result`}>View result</Link>
      </p>
    </Notice>
  );
}

/** One figure in the stats grid. The dt/dd pair stays adjacent: the e2e harnesses read the dd after a dt label. */
export function Stat({ label, className, valueClass, children, tag }: {
  label: string; className?: string; valueClass?: string; children: ReactNode; tag?: string;
}) {
  return (
    <div className={className ? `live-stat ${className}` : 'live-stat'}>
      <dt>{label}</dt>
      <dd className={valueClass}>{children}</dd>
      {tag && <span className="live-stat__tag">{tag}</span>}
    </div>
  );
}
