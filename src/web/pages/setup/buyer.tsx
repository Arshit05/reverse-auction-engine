// Buyer list, invite links, publish and create form (FR-02, FR-04, FR-05, FR-18m).
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { formatINR, parsePaise } from '../../../shared/money.ts';
import { auctionInputSchema } from '../../../shared/schemas.ts';
import type { AuctionList, BuyerAuctionItem } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { auctionPath, errorMessage, formatIST, istInputToIso, stateLabel } from './format.ts';
import { InvitePanel } from './invites.tsx';
import { errorCode, Field, FormError, formValues, SignedIn, useLoad, useSubmit } from './ui.tsx';

export function BuyerHome() {
  return (
    <SignedIn role="buyer">
      <BuyerList />
    </SignedIn>
  );
}

function BuyerList() {
  const { data, error, reload } = useLoad<AuctionList>('/auctions');
  return (
    <>
      <h1>My auctions</h1>
      <p>
        <Link to="/buyer/auctions/new">Create auction</Link>
      </p>
      <FormError message={error} />
      {!data && !error && <p>Loading...</p>}
      {data?.view === 'buyer' && data.auctions.length === 0 && <p>No auctions yet.</p>}
      {data?.view === 'buyer' &&
        data.auctions.map((auction) => <BuyerAuction key={auction.id} auction={auction} reload={reload} />)}
    </>
  );
}

function BuyerAuction({ auction, reload }: { auction: BuyerAuctionItem; reload: () => Promise<void> }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const base = `/auctions/${encodeURIComponent(auction.id)}`;
  const path = auctionPath('buyer', auction.id, auction.state);
  const open = ['draft', 'scheduled', 'live'].includes(auction.state);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
      setConfirming(false);
      await reload();
    } catch (e) {
      setError(errorMessage(errorCode(e)));
    } finally {
      setBusy(false);
    }
  }

  const publish = () =>
    run(async () => {
      await api('POST', `${base}/publish`);
    });

  return (
    <section>
      <h2>{path ? <Link to={path}>{auction.product}</Link> : auction.product}</h2>
      <p>
        <span className="badge">{stateLabel(auction.state)}</span> | {auction.qty} {auction.unit} | {formatIST(auction.startAt)} to{' '}
        {formatIST(auction.endAt)}
        <br />
        Invited (joined, or link not yet used): {auction.invitedCount} | Approved: {auction.approvedCount}
        {auction.state !== 'draft' && auction.pendingCount > 0 && <> | {auction.pendingCount} waiting for approval</>}
        {auction.state === 'draft' && <> | You can approve suppliers after publishing.</>}
      </p>
      {open && auction.approvedCount < 3 && <p>Warning: fewer than 3 approved sellers.</p>}
      {path && <Link to={path}>Manage suppliers</Link>}{' '}
      {auction.state === 'draft' && (
        <>
          <button
            type="button"
            disabled={busy || auction.invitedCount < 3}
            onClick={() => (auction.approvedCount < 3 ? setConfirming(true) : void publish())}
          >
            Publish
          </button>
          {auction.invitedCount < 3 && <span> Invite at least 3 sellers to publish.</span>}
          {auction.invitedCount >= 3 && auction.approvedCount < 3 && (
            <p>
              Publishing needs 3 invited sellers, but only {auction.approvedCount} approved so far. Only approved
              sellers can bid; sellers not approved by the start time cannot take part.
            </p>
          )}
          {confirming && (
            <p role="alertdialog" aria-label="Confirm publish">
              Only {auction.approvedCount} of your invited sellers are approved. Publish anyway?{' '}
              <button type="button" disabled={busy} onClick={() => void publish()}>
                Publish anyway
              </button>{' '}
              <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </p>
          )}
        </>
      )}
      <InvitePanel
        auctionId={auction.id}
        open={open}
        registeredCount={auction.registeredCount}
        unusedCount={auction.unusedCount}
        onChange={reload}
      />
      <FormError message={error} />
    </section>
  );
}

/** Echoes a typed rupee amount in Indian grouping (NFR-10). */
function Amount({ value }: { value: string }) {
  const paise = parsePaise(value.trim());
  return paise === null ? null : <p>{formatINR(paise)}</p>;
}

export function CreateAuction() {
  const navigate = useNavigate();
  const form = useSubmit();
  const [amounts, setAmounts] = useState({ ceiling: '', reserve: '', step: '' });

  return (
    <SignedIn role="buyer">
      <h1>Create auction</h1>
      <p>
        <Link to="/buyer">Back to my auctions</Link>
      </p>
      <p>Prices are per unit, delivered, excluding tax, in rupees.</p>
      <form
        noValidate
        onChange={(event) => {
          const data = new FormData(event.currentTarget);
          setAmounts({
            ceiling: String(data.get('ceiling')),
            reserve: String(data.get('reserve')),
            step: String(data.get('step')),
          });
        }}
        onSubmit={(event) => {
          const value = formValues(event);
          const input = {
            product: value('product'),
            qty: Number(value('qty')),
            unit: value('unit'),
            deliveryTerms: value('deliveryTerms'),
            ceiling: value('ceiling').trim(),
            reserve: value('reserve').trim() || null,
            step: value('step').trim(),
            startAt: istInputToIso(value('startAt')),
            durationMin: Number(value('durationMin')),
          };
          void form.submit(auctionInputSchema, input, async () => {
            await api('POST', '/auctions', input);
            await navigate('/buyer');
          });
        }}
      >
        <Field label="Product" name="product" maxLength={200} errors={form.fields} />
        <Field label="Quantity" name="qty" inputMode="numeric" errors={form.fields} />
        <Field label="Unit (for example kg)" name="unit" maxLength={30} errors={form.fields} />
        <Field label="Delivery terms" name="deliveryTerms" maxLength={1000} multiline errors={form.fields} />
        <Field
          label="Ceiling price (INR)"
          name="ceiling"
          inputMode="decimal"
          hint="The starting limit: bids above this are not accepted. Sellers can see it once approved."
          errors={form.fields}
        />
        <Amount value={amounts.ceiling} />
        <Field
          label="Reserve price (INR, optional, hidden from sellers)"
          name="reserve"
          inputMode="decimal"
          optional
          hint="The highest price you will accept. If the lowest bid stays above it, the auction closes with no winner. Sellers never see it."
          errors={form.fields}
        />
        <Amount value={amounts.reserve} />
        <Field
          label="Minimum step (INR)"
          name="step"
          inputMode="decimal"
          hint="How much lower each new best bid must be."
          errors={form.fields}
        />
        <Amount value={amounts.step} />
        <Field
          label="Start (IST)"
          name="startAt"
          type="datetime-local"
          hint="Indian time. Must be in the future. Bidding opens at this time."
          errors={form.fields}
        />
        <Field
          label="Duration (minutes)"
          name="durationMin"
          inputMode="numeric"
          hint="How long bidding lasts, from 1 to 10080 minutes. It may be extended if a new lowest bid arrives near the end."
          errors={form.fields}
        />
        <FormError message={form.error} />
        <button disabled={form.busy}>Save draft</button>
      </form>
      <p>After saving, create invite links from the auction list, then publish.</p>
    </SignedIn>
  );
}
