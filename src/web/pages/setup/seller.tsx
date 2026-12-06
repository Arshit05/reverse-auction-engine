// Seller home (FR-61).
import type { ApprovalStatus, AuctionList } from '../../../shared/types.ts';
import { AuctionCard } from '../../components/AuctionCard.tsx';
import { approvalTone, Badge, stateTone } from '../../components/Badge.tsx';
import { ButtonLink } from '../../components/Button.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { Notice } from '../../components/Notice.tsx';
import { PageHeader } from '../../components/PageHeader.tsx';
import { Loading } from '../../components/States.tsx';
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
  const auctions = data?.view === 'seller' ? data.auctions : null;
  return (
    <>
      <PageHeader title="My invitations" description="Auctions you have been invited to, and where each one stands." />
      <FormError message={error} />
      {!data && !error && <Loading />}
      {auctions?.length === 0 && (
        <EmptyState title="Waiting for your first invitation">
          <p>
            You have no invitations yet. To bid, a buyer must invite you with a link. Open the link they send you.
          </p>
          <p className="hint">Once you accept, the buyer reviews your company details and approves you before you can bid.</p>
        </EmptyState>
      )}
      {auctions?.map((auction) => {
        const path = auctionPath('seller', auction.id, auction.state);
        return (
          <AuctionCard
            key={auction.id}
            title={auction.product}
            badges={
              <>
                <Badge tone={approvalTone(auction.approvalStatus)}>
                  Your approval: {approvalLabels.get(auction.approvalStatus)}
                </Badge>
                <Badge tone={stateTone(auction.state)}>{stateLabel(auction.state)}</Badge>
              </>
            }
            facts={[
              { label: 'Quantity', value: `${auction.qty} ${auction.unit}` },
              { label: 'Starts', value: formatIST(auction.startAt) },
              { label: 'Ends', value: formatIST(auction.endAt) },
            ]}
            notices={
              auction.approvalStatus === 'pending' && (
                <Notice tone="warning">The buyer has not approved you yet; you cannot bid until then.</Notice>
              )
            }
            actions={
              <>
                {path && <ButtonLink to={path}>Open</ButtonLink>}
                {auction.approvalStatus === 'rejected' && (
                  <ButtonLink to={`/seller/profile/${encodeURIComponent(auction.buyerId)}`} variant="secondary">
                    Correct and resubmit details
                  </ButtonLink>
                )}
              </>
            }
          />
        );
      })}
    </>
  );
}
