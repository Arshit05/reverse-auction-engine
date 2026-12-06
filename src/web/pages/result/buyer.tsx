// Buyer result: award, original award after an override, override with confirmation, CSV (FR-16, FR-17, FR-40).
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { formatINR } from '../../../shared/money.ts';
import { overrideSchema } from '../../../shared/schemas.ts';
import type { AwardView, BuyerResult } from '../../../shared/types.ts';
import { api, ApiRequestError } from '../../api.ts';
import { Badge, stateTone } from '../../components/Badge.tsx';
import { Button } from '../../components/Button.tsx';
import { Card } from '../../components/Card.tsx';
import { KeyFacts } from '../../components/KeyFacts.tsx';
import { Notice } from '../../components/Notice.tsx';
import { PageHeader } from '../../components/PageHeader.tsx';
import { Loading } from '../../components/States.tsx';
import { formatIST, stateLabel } from '../setup/format.ts';
import { FormError, SignedIn, useLoad } from '../setup/ui.tsx';
import { overrideErrorMessage } from './format.ts';
import { Outcome } from './Outcome.tsx';

export function BuyerResultPage() {
  const { auctionId = '' } = useParams();
  return (
    <SignedIn role="buyer">
      <p className="back-link">
        <Link to="/buyer">Back to my auctions</Link>
      </p>
      <Result key={auctionId} auctionId={auctionId} />
    </SignedIn>
  );
}

function Result({ auctionId }: { auctionId: string }) {
  const result = useLoad<BuyerResult>(`/auctions/${encodeURIComponent(auctionId)}/result`);
  const [updated, setUpdated] = useState<BuyerResult | null>(null);
  if (!result.data) return result.error ? <FormError message={result.error} /> : <Loading />;
  const data = updated ?? result.data;
  const a = data.auction;
  return (
    <>
      <PageHeader title={`Result: ${a.product}`} />
      <Award data={data} />
      <Card>
        <KeyFacts
          facts={[
            {
              label: 'Status',
              value: <Badge tone={stateTone(a.state)}>{stateLabel(a.state)}</Badge>,
            },
            { label: 'Quantity', value: `${a.qty} ${a.unit}` },
            { label: 'Started', value: formatIST(a.startAt) },
            { label: 'Ended', value: formatIST(a.endAt) },
          ]}
        />
      </Card>
      <Override auctionId={auctionId} data={data} onDone={setUpdated} />
      <section>
        <h2>History</h2>
        <p className="hint">The full record of bids and awards for this auction.</p>
        <p className="actions">
          <a className="button btn-secondary" href={`/api/auctions/${encodeURIComponent(auctionId)}/export.csv`} download>
            Download bid and award history (CSV)
          </a>
        </p>
      </section>
    </>
  );
}

function AwardLine({ award, unit }: { award: AwardView; unit: string }) {
  return (
    <>
      {award.companyName} at {formatINR(award.amountPaise)} per {unit}
    </>
  );
}

function Award({ data }: { data: BuyerResult }) {
  const { award, originalAward, auction } = data;
  if (!award) {
    return (
      <Outcome tone={auction.state === 'cancelled' ? 'danger' : 'warning'} label="Award" headline="No winner">
        <p>
          {auction.state === 'cancelled'
            ? 'The auction was cancelled. There is no winner.'
            : 'No award was made. There is no winner.'}
        </p>
      </Outcome>
    );
  }
  const total = formatINR(BigInt(award.amountPaise) * BigInt(auction.qty));
  return (
    <>
      <Outcome tone="success" label="Awarded" headline={award.companyName}>
        <p>
          {formatINR(award.amountPaise)} per {auction.unit}. Order total {total}.
        </p>
      </Outcome>
      <section>
        <h2>Award</h2>
        <KeyFacts
          facts={[
            {
              label: `Current award${data.overridden ? ' (changed by you)' : ' (automatic: lowest price)'}`,
              value: (
                <>
                  <AwardLine award={award} unit={auction.unit} />
                  <br />
                  Order total {total}
                </>
              ),
            },
            ...(originalAward
              ? [
                  {
                    label: 'Original automatic award (kept on record)',
                    value: <AwardLine award={originalAward} unit={auction.unit} />,
                  },
                  {
                    label: 'Reason you gave for the change',
                    value: award.reason,
                  },
                ]
              : []),
            ...(data.savingsPaise !== null
              ? [
                  {
                    label: 'Savings against ceiling',
                    value: `${formatINR(data.savingsPaise)} per ${auction.unit}; ${formatINR(BigInt(data.savingsPaise) * BigInt(auction.qty))} total`,
                  },
                ]
              : []),
          ]}
        />
      </section>
    </>
  );
}

function Override({ auctionId, data, onDone }: { auctionId: string; data: BuyerResult; onDone: (r: BuyerResult) => void }) {
  const [sellerId, setSellerId] = useState('');
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { award, auction } = data;

  if (data.overridden) {
    return (
      <section>
        <h2>Change the award</h2>
        <Notice role="status">The award was changed. It can be changed only once, so no further change is possible.</Notice>
      </section>
    );
  }
  if (!award || !data.overrideDeadline) return null;
  if (Date.parse(data.overrideDeadline) <= Date.now()) {
    return (
      <section>
        <h2>Change the award</h2>
        <Notice>The 24 hour window to change the award ended at {formatIST(data.overrideDeadline)}.</Notice>
      </section>
    );
  }
  if (data.candidates.length === 0) {
    return (
      <section>
        <h2>Change the award</h2>
        <Notice>
          You can change the award until {formatIST(data.overrideDeadline)}, once. No other approved seller has a price at or
          below your reserve, so there is nobody to choose.
        </Notice>
      </section>
    );
  }
  const target = data.candidates.find((c) => c.sellerId === sellerId);
  const input = { sellerId, reason: reason.trim() };

  function review() {
    setError('');
    if (!target) return setError('Choose a seller.');
    if (!overrideSchema.safeParse(input).success) return setError('Give a reason of at least 10 characters.');
    setConfirming(true);
  }

  async function confirm() {
    setBusy(true);
    setError('');
    try {
      onDone(await api<BuyerResult>('POST', `/auctions/${encodeURIComponent(auctionId)}/override`, input));
    } catch (e) {
      setConfirming(false);
      setError(e instanceof ApiRequestError ? overrideErrorMessage(e.body) : overrideErrorMessage({ error: 'internal_error' }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>Change the award</h2>
      <p>
        You can change the award once, until {formatIST(data.overrideDeadline)}. Pick another approved seller whose price is at or
        below your reserve, and give a reason. The original award stays on record.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          review();
        }}
      >
        <div className="field">
          <label htmlFor="override-seller">Award to</label>
          <select
            id="override-seller"
            value={sellerId}
            onChange={(e) => {
              setSellerId(e.target.value);
              setConfirming(false);
            }}
          >
            <option value="">Choose a seller</option>
            {data.candidates.map((c) => (
              <option key={c.sellerId} value={c.sellerId}>
                Rank {c.rank}: {c.companyName}, {formatINR(c.bestPaise)} per {auction.unit}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="override-reason">Reason (at least 10 characters, kept in the audit record)</label>
          <textarea
            id="override-reason"
            value={reason}
            maxLength={500}
            onChange={(e) => {
              setReason(e.target.value);
              setConfirming(false);
            }}
          />
        </div>
        {!confirming && (
          <p className="actions">
            <Button disabled={busy}>Review the change</Button>
          </p>
        )}
      </form>
      {confirming && target && (
        <div role="group" aria-label="Confirm change of award">
          <Notice tone="warning" className="confirm-change">
            <p className="notice__title">Please confirm. This cannot be undone and can be done only once.</p>
            <ul>
              <li>
                Now: <AwardLine award={award} unit={auction.unit} />
              </li>
              <li>
                Change to: {target.companyName} at {formatINR(target.bestPaise)} per {auction.unit}
              </li>
              <li>
                Price difference: {formatINR(target.bestPaise - award.amountPaise)} per {auction.unit} more;{' '}
                {formatINR(BigInt(target.bestPaise - award.amountPaise) * BigInt(auction.qty))} more in total
              </li>
            </ul>
            <p className="actions">
              <Button type="button" disabled={busy} onClick={() => void confirm()}>
                Yes, change the award to {target.companyName}
              </Button>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>
                Keep the current award
              </Button>
            </p>
          </Notice>
        </div>
      )}
      <FormError message={error} />
    </section>
  );
}
