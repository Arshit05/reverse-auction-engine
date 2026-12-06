// Seller result: own outcome only (FR-60, UX-07b). Never shows other sellers, prices or the reserve (SEC-031).
import { Link, useParams } from 'react-router';
import type { SellerResult } from '../../../shared/types.ts';
import { Badge, stateTone } from '../../components/Badge.tsx';
import { KeyFacts } from '../../components/KeyFacts.tsx';
import { Notice } from '../../components/Notice.tsx';
import { PageHeader } from '../../components/PageHeader.tsx';
import { Loading } from '../../components/States.tsx';
import { formatIST, stateLabel } from '../setup/format.ts';
import { FormError, SignedIn, useLoad } from '../setup/ui.tsx';
import { sellerHeadline } from './format.ts';
import { Outcome, type OutcomeTone } from './Outcome.tsx';

export function SellerResultPage() {
  const { auctionId = '' } = useParams();
  return (
    <SignedIn role="seller">
      <p className="back-link">
        <Link to="/seller">Back to my auctions</Link>
      </p>
      <Result key={auctionId} auctionId={auctionId} />
    </SignedIn>
  );
}

const tones: Record<SellerResult['outcome'], OutcomeTone> = {
  won: 'success',
  not_won: 'warning',
  no_winner: 'warning',
  cancelled: 'danger',
};

function Result({ auctionId }: { auctionId: string }) {
  const result = useLoad<SellerResult>(`/auctions/${encodeURIComponent(auctionId)}/result`);
  if (!result.data) return result.error ? <FormError message={result.error} /> : <Loading />;
  const r = result.data;
  const a = r.auction;
  return (
    <>
      <PageHeader title={`Result: ${a.product}`} />
      <Outcome tone={tones[r.outcome]} label="Your result" headline={sellerHeadline(r)}>
        {r.outcome === 'cancelled' && r.cancelReason && <p>Reason given by the buyer: {r.cancelReason}</p>}
        {r.outcome !== 'cancelled' && <p>{r.bidPlaced ? 'You placed a bid.' : 'You placed no bid.'}</p>}
        {r.rank !== null && <p>Your final rank: {r.rank}.</p>}
        {r.wonBySelection && <p>The buyer chose your offer for the award.</p>}
        {r.outcome === 'not_won' && r.changedAt && (
          <p>The buyer changed the award on {formatIST(r.changedAt)}. You had the lowest price before that.</p>
        )}
      </Outcome>
      {r.changeableUntil && (
        <Notice tone="warning">
          The buyer may still change the award until {formatIST(r.changeableUntil)}. This result can change until then.
        </Notice>
      )}
      <section>
        <h2>Auction</h2>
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
      </section>
    </>
  );
}
