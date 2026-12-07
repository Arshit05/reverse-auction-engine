// Seller home (FR-61, FR-75, FR-76).
import { useCallback } from 'react';
import type { ApprovalStatus, AuctionList } from '../../../shared/types.ts';
import { AuctionCard } from '../../components/AuctionCard.tsx';
import { approvalTone, Badge, stateTone } from '../../components/Badge.tsx';
import { ButtonLink } from '../../components/Button.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { useNotificationSignal } from '../../components/Notifications.tsx';
import { Notice } from '../../components/Notice.tsx';
import { PageHeader } from '../../components/PageHeader.tsx';
import { Loading } from '../../components/States.tsx';
import { auctionPath, formatIST, stateLabel } from './format.ts';
import { SellerListed } from './seller-listed.tsx';
import { FormError, SignedIn, useLoad, useOnChange } from './ui.tsx';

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
  const { data, error, reload } = useLoad<AuctionList>('/auctions');
  const auctions = data?.view === 'seller' ? data.auctions : null;
  const notified = useNotificationSignal();
  useOnChange(notified, reload);
  const refresh = useCallback(() => void reload(), [reload]);
  return (
    <>
      <PageHeader title="My invitations" description="Your auctions, and listed auctions you can ask to join." />
      <FormError message={error} />
      {!data && !error && <Loading />}
      {auctions?.length === 0 && (
        <EmptyState title="Waiting for your first invitation">
          <p>
            You have no invitations yet. Ask to join an upcoming listed auction below, or open the invite link a buyer
            sends you.
          </p>
          <p className="hint">Either way, the buyer reviews your company details and approves you before you can bid.</p>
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
              <>
                {auction.approvalStatus === 'pending' && (
                  <Notice tone="warning">The buyer has not approved you yet; you cannot bid until then.</Notice>
                )}
                {auction.state === 'waiting' && (
                  <Notice tone="warning">The auction did not start yet. The buyer will choose a new start time.</Notice>
                )}
              </>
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
      <SellerListed onChange={refresh} />
    </>
  );
}
