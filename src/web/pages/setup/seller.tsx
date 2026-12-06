// Seller home (FR-61).
import { Link } from 'react-router';
import type { ApprovalStatus, AuctionList } from '../../../shared/types.ts';
import { auctionPath, formatIST, stateLabel } from './format.ts';
import { FormError, SignedIn, useLoad } from './ui.tsx';

const approvalLabels = new Map<ApprovalStatus, string>([
  ['pending', 'Pending'],
  ['approved', 'Approved'],
  ['rejected', 'Rejected'],
]);

export function SellerHome() {
  return (
    <SignedIn role="seller">
      <SellerList />
    </SignedIn>
  );
}

function SellerList() {
  const { data, error } = useLoad<AuctionList>('/auctions');
  return (
    <>
      <h1>My invitations</h1>
      <FormError message={error} />
      {!data && !error && <p>Loading...</p>}
      {data?.view === 'seller' && data.auctions.length === 0 && <p>
          No published auctions yet. Your invitation is registered. The buyer must approve your company details and
          publish the auction. There is no email: come back to this page to see updates.
        </p>}
      {data?.view === 'seller' &&
        data.auctions.map((auction) => {
          const path = auctionPath('seller', auction.id, auction.state);
          return (
            <section key={auction.id}>
              <h2>{auction.product}</h2>
              <p>
                <span className="badge">{stateLabel(auction.state)}</span> | {auction.qty} {auction.unit} | {formatIST(auction.startAt)} to{' '}
                {formatIST(auction.endAt)}
                <br />
                Your approval: {approvalLabels.get(auction.approvalStatus)}
                {auction.approvalStatus === 'pending' && ' (the buyer has not approved you yet; you cannot bid until then)'}
              </p>
              {path && <Link to={path}>Open</Link>}{' '}
              {auction.approvalStatus === 'rejected' && (
                <Link to={`/seller/profile/${encodeURIComponent(auction.buyerId)}`}>Correct and resubmit details</Link>
              )}
            </section>
          );
        })}
    </>
  );
}
