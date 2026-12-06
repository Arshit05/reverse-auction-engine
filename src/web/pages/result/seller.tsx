// Seller result: own outcome only (FR-60, UX-07b). Never shows other sellers, prices or the reserve (SEC-031).
import { Link, useParams } from 'react-router';
import type { SellerResult } from '../../../shared/types.ts';
import { formatIST, stateLabel } from '../setup/format.ts';
import { FormError, SignedIn, useLoad } from '../setup/ui.tsx';
import { sellerHeadline } from './format.ts';

export function SellerResultPage() {
  const { auctionId = '' } = useParams();
  return (
    <SignedIn role="seller">
      <p>
        <Link to="/seller">Back to my auctions</Link>
      </p>
      <Result key={auctionId} auctionId={auctionId} />
    </SignedIn>
  );
}

function Result({ auctionId }: { auctionId: string }) {
  const result = useLoad<SellerResult>(`/auctions/${encodeURIComponent(auctionId)}/result`);
  if (!result.data) return result.error ? <FormError message={result.error} /> : <p>Loading...</p>;
  const r = result.data;
  const a = r.auction;
  return (
    <>
      <h1>Result: {a.product}</h1>
      <p>
        <strong className="badge">{stateLabel(a.state)}</strong> | {a.qty} {a.unit} | {formatIST(a.startAt)} to{' '}
        {formatIST(a.endAt)}
      </p>
      <section>
        <h2>Your result</h2>
        <p role="status">
          <strong>{sellerHeadline(r)}</strong>
        </p>
        {r.outcome === 'cancelled' && r.cancelReason && <p>Reason given by the buyer: {r.cancelReason}</p>}
        {r.outcome !== 'cancelled' && (
          <p>{r.bidPlaced ? 'You placed a bid.' : 'You placed no bid.'}</p>
        )}
        {r.rank !== null && <p>Your final rank: {r.rank}.</p>}
        {r.wonBySelection && <p>The buyer chose your offer for the award.</p>}
        {r.outcome === 'not_won' && r.changedAt && (
          <p>The buyer changed the award on {formatIST(r.changedAt)}. You had the lowest price before that.</p>
        )}
        {r.changeableUntil && (
          <p>The buyer may still change the award until {formatIST(r.changeableUntil)}. This result can change until then.</p>
        )}
      </section>
    </>
  );
}
