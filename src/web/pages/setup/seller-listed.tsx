// Seller side of listed auctions (FR-75, FR-76): upcoming list, join request form and own requests.
// Shows only the SEC-095 listing fields; output is escaped by React (SEC-044).
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { joinRequestSchema } from '../../../shared/schemas.ts';
import type { ListingItem, ListingList, SellerJoinRequestList } from '../../../shared/types.ts';
import { api, ApiRequestError } from '../../api.ts';
import { AuctionCard } from '../../components/AuctionCard.tsx';
import { Badge } from '../../components/Badge.tsx';
import { Button, ButtonLink } from '../../components/Button.tsx';
import { Notice } from '../../components/Notice.tsx';
import { useNotificationSignal } from '../../components/Notifications.tsx';
import { Loading } from '../../components/States.tsx';
import { auctionPath, formatIST } from './format.ts';
import { myStatusBadge, requestAuctionNote, requestsOutsideListing } from './listed-format.ts';
import { ProfileFields, readProfile, useLatestProfile } from './onboarding.tsx';
import { caughtMessage, Field, FormError, formValues, useLoad, useOnChange, useSubmit } from './ui.tsx';

const NAME_NOTE = 'name given by the buyer, not verified by Dippr';

/** `onChange` reloads the seller's invitations after an approval or a new request. */
export function SellerListed({ onChange }: { onChange: () => void }) {
  const listings = useLoad<ListingList>('/listings');
  const requests = useLoad<SellerJoinRequestList>('/join-requests');
  const [openId, setOpenId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const messageRef = useRef<HTMLDivElement>(null);
  const notified = useNotificationSignal();
  const reloadListings = listings.reload;
  const reloadRequests = requests.reload;

  const reload = useCallback(() => {
    void reloadListings();
    void reloadRequests();
  }, [reloadListings, reloadRequests]);
  const onNotified = useCallback(() => {
    setMessage(''); // "request sent" is out of date once something new has happened
    reload();
  }, [reload]);
  useOnChange(notified, onNotified);
  // Listings are not pushed (SEC-095): fetch again when the seller comes back to the page.
  useEffect(() => {
    const onFocus = () => {
      reload();
      onChange();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [reload, onChange]);
  useEffect(() => {
    if (message) messageRef.current?.focus();
  }, [message]);

  const done = (text: string) => {
    setOpenId(null);
    setMessage(text);
    reload();
    onChange();
  };

  const items = listings.data?.listings;
  const reasons = new Map(requests.data?.requests.map((r) => [r.auctionId, r.rejectReason]));
  return (
    <>
      <h2>Upcoming listed auctions</h2>
      <p className="hint">Ask to join. The buyer decides who can take part. Delivery terms are shown after approval.</p>
      {message && (
        <div ref={messageRef} tabIndex={-1}>
          <Notice role="status">
            <p>{message}</p>
          </Notice>
        </div>
      )}
      <FormError message={listings.error || requests.error} />
      {!listings.data && !listings.error && <Loading />}
      {items?.length === 0 && <p>There are no upcoming listed auctions yet.</p>}
      {items?.map((item) => (
        <Listing
          key={item.auctionId}
          item={item}
          reason={reasons.get(item.auctionId) ?? null}
          open={openId === item.auctionId}
          onOpen={() => {
            setMessage('');
            setOpenId(item.auctionId);
          }}
          onClose={() => setOpenId(null)}
          onDone={done}
        />
      ))}
      {listings.data && requests.data && (
        <MyRequests requests={requestsOutsideListing(requests.data.requests, listings.data.listings)} />
      )}
    </>
  );
}

type ListingProps = {
  item: ListingItem;
  reason: string | null;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onDone: (message: string) => void;
};

function Listing({ item, reason, open, onOpen, onClose, onDone }: ListingProps) {
  const badge = myStatusBadge(item.myStatus);
  const buttonId = `join-${item.auctionId}`;
  const path = auctionPath('seller', item.auctionId, 'scheduled');
  return (
    <AuctionCard
      level={3}
      title={item.product}
      badges={badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
      facts={[
        { label: 'Buyer', value: item.buyerName, note: NAME_NOTE },
        { label: 'Quantity', value: `${item.qty} ${item.unit}` },
        { label: 'Starts', value: formatIST(item.startAt) },
        { label: 'Duration', value: `${item.durationMin} minutes` },
        { label: 'Requests close', value: formatIST(item.requestsCloseAt) },
      ]}
      notices={
        item.myStatus === 'not_approved' && reason ? (
          <Notice tone="danger">
            <p>Buyer's reason: {reason}</p>
          </Notice>
        ) : null
      }
      actions={
        <>
          {item.myStatus === 'none' && !open && (
            <Button type="button" id={buttonId} onClick={onOpen}>
              Request to join<span className="visually-hidden"> the auction for {item.product}</span>
            </Button>
          )}
          {(item.myStatus === 'approved' || item.myStatus === 'invited') && path && (
            <ButtonLink to={path}>Open</ButtonLink>
          )}
        </>
      }
    >
      {item.myStatus === 'none' && open && (
        <JoinForm
          item={item}
          onDone={onDone}
          onCancel={() => {
            onClose();
            requestAnimationFrame(() => document.getElementById(buttonId)?.focus());
          }}
        />
      )}
    </AuctionCard>
  );
}

/** SEC-105: the warning is always shown and the consent box starts unticked, on every request. */
function JoinForm({ item, onDone, onCancel }: {
  item: ListingItem; onDone: (message: string) => void; onCancel: () => void;
}) {
  const latest = useLatestProfile();
  const form = useSubmit();
  const ref = useRef<HTMLFormElement>(null);
  const ready = latest !== null;
  useEffect(() => {
    if (ready) ref.current?.querySelector('input')?.focus();
  }, [ready]);
  if (!latest) return <Loading />;

  return (
    <form
      ref={ref}
      noValidate
      aria-label={`Request to join the auction for ${item.product}`}
      onSubmit={(event) => {
        const value = formValues(event);
        const input = { profile: readProfile(value), consent: value('consent') === 'on' };
        void form.submit(joinRequestSchema, input, async () => {
          try {
            await api('POST', `/auctions/${encodeURIComponent(item.auctionId)}/join-requests`, input);
          } catch (e) {
            // Closed, already asked or gone: the form cannot succeed, so show why and reload the list.
            if (e instanceof ApiRequestError && e.status === 409) return onDone(caughtMessage(e));
            if (e instanceof ApiRequestError && e.status === 404) return onDone('This auction is no longer listed.');
            throw e;
          }
          onDone(`Request sent for ${item.product}. You will be notified when the buyer decides.`);
        });
      }}
    >
      <h4>Your company details</h4>
      {latest.profile && <p className="hint">Filled in from your last details. Check them before you send.</p>}
      <ProfileFields errors={form.fields} initial={latest.profile ?? undefined} />
      <Notice tone="warning" role="note">
        <p>
          The buyer, {item.buyerName} ({NAME_NOTE}), has not been verified. Your company details (company, GSTIN,
          contact) will be shared only with this buyer.
        </p>
      </Notice>
      <Field label="I agree to share my company details with this buyer" name="consent" type="checkbox" errors={form.fields} />
      <FormError message={form.fields.profile ?? form.error} />
      <div className="actions">
        <Button disabled={form.busy}>Send request</Button>
        <Button type="button" variant="secondary" disabled={form.busy} onClick={onCancel}>
          Not now
        </Button>
      </div>
    </form>
  );
}

function MyRequests({ requests }: { requests: SellerJoinRequestList['requests'] }) {
  const { hash } = useLocation();
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = requests.length > 0;
  // A "not approved" notification opens this part of the page.
  useEffect(() => {
    if (shown && hash === '#my-requests') heading.current?.focus();
  }, [shown, hash]);
  if (!shown) return null;
  return (
    <>
      <h2 id="my-requests" ref={heading} tabIndex={-1}>
        My requests
      </h2>
      {requests.map((request) => {
        const badge = myStatusBadge(request.status);
        const note = requestAuctionNote(request);
        return (
          <AuctionCard
            key={request.auctionId}
            level={3}
            title={request.product}
            badges={badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
            facts={[
              { label: 'Buyer', value: request.buyerName, note: NAME_NOTE },
              { label: 'Quantity', value: `${request.qty} ${request.unit}` },
              { label: 'Starts', value: formatIST(request.startAt) },
              { label: 'Duration', value: `${request.durationMin} minutes` },
            ]}
            notices={
              <>
                {note && (
                  <Notice tone="warning">
                    <p>{note}</p>
                  </Notice>
                )}
                {request.rejectReason && (
                  <Notice tone="danger">
                    <p>Buyer's reason: {request.rejectReason}</p>
                  </Notice>
                )}
              </>
            }
          />
        );
      })}
    </>
  );
}
