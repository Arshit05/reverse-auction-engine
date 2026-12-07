// Buyer list, invite links, publish and create form (FR-02, FR-04, FR-05, FR-18m, FR-73).
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { formatINR, parsePaise } from '../../../shared/money.ts';
import { auctionInputSchema, startTimeSchema } from '../../../shared/schemas.ts';
import type { AuctionList, BuyerAuctionItem } from '../../../shared/types.ts';
import { api, ApiRequestError } from '../../api.ts';
import { AuctionCard } from '../../components/AuctionCard.tsx';
import { Badge, stateTone } from '../../components/Badge.tsx';
import { Button, ButtonLink } from '../../components/Button.tsx';
import { Card } from '../../components/Card.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { ChoiceCards } from '../../components/Field.tsx';
import { useNotificationSignal } from '../../components/Notifications.tsx';
import { Notice } from '../../components/Notice.tsx';
import { PageHeader } from '../../components/PageHeader.tsx';
import { Loading } from '../../components/States.tsx';
import {
  auctionPath, formatIST, istInputToIso, publishErrorMessage, serverFieldErrors, startTimeRequest, stateLabel,
  type FieldErrors,
} from './format.ts';
import { InvitePanel } from './invites.tsx';
import { LISTED_START_RULE, requestCountText } from './listed-format.ts';
import { BusinessNameForm, WaitingBanner } from './listed.tsx';
import { caughtMessage, errorCode, Field, FormError, formValues, SignedIn, useLoad, useOnChange, useSubmit } from './ui.tsx';

export function BuyerHome() {
  return (
    <SignedIn role="buyer">
      <BuyerList />
    </SignedIn>
  );
}

function BuyerList() {
  const { data, error, reload } = useLoad<AuctionList>('/auctions');
  const auctions = data?.view === 'buyer' ? data.auctions : null;
  // A new request or a missed start changes the counts and banners shown here.
  const notified = useNotificationSignal();
  useOnChange(notified, reload);
  return (
    <>
      <PageHeader
        title="My auctions"
        description="Create an auction, invite suppliers and follow each one here."
        actions={<ButtonLink to="/buyer/auctions/new">Create auction</ButtonLink>}
      />
      <FormError message={error} />
      {!data && !error && <Loading />}
      {auctions?.length === 0 && (
        <EmptyState title="Run your first auction">
          <p>No auctions yet. It takes three steps:</p>
          <ol className="steps">
            <li>Describe the product, quantity and price rules.</li>
            <li>Invite your suppliers with a private link each.</li>
            <li>Publish, then watch the bids come in.</li>
          </ol>
        </EmptyState>
      )}
      {auctions?.map((auction) => <BuyerAuction key={auction.id} auction={auction} reload={reload} />)}
    </>
  );
}

function BuyerAuction({ auction, reload }: { auction: BuyerAuctionItem; reload: () => Promise<void> }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [changing, setChanging] = useState(false);
  const [startErrors, setStartErrors] = useState<FieldErrors>({});
  const [naming, setNaming] = useState(false);
  const listed = auction.visibility === 'listed';
  const startName = `startAt-${auction.id}`;
  const base = `/auctions/${encodeURIComponent(auction.id)}`;
  const path = auctionPath('buyer', auction.id, auction.state);
  const open = ['draft', 'scheduled', 'live', 'waiting'].includes(auction.state);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
      setConfirming(false);
      await reload();
    } catch (e) {
      // A listed publish without a business name asks for it here (FR-74).
      if (errorCode(e) === 'display_name_required') return setNaming(true);
      // Field errors (for example start_in_past) have no input on this card, so show their text here.
      setError((e instanceof ApiRequestError && publishErrorMessage(e.body)) || caughtMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveStart(event: FormEvent<HTMLFormElement>) {
    const value = formValues(event);
    const request = startTimeRequest(value(startName), startTimeSchema, startName);
    if ('errors' in request) return void setStartErrors(request.errors);
    setStartErrors({});
    setBusy(true);
    setError('');
    try {
      await api('PATCH', base, request.body);
      setChanging(false);
      await reload();
    } catch (e) {
      if (e instanceof ApiRequestError && e.body.fields) {
        const errors = serverFieldErrors(e.body);
        setStartErrors({ [startName]: errors.startAt ?? caughtMessage(e) });
      } else {
        setError(caughtMessage(e));
      }
    } finally {
      setBusy(false);
    }
  }

  const publish = () =>
    run(async () => {
      await api('POST', `${base}/publish`);
    });

  const badges = (
    <>
      {listed && <Badge tone="info">Listed</Badge>}
      {auction.openRequestCount > 0 && ['scheduled', 'waiting'].includes(auction.state) && (
        <Badge tone="warning">{requestCountText(auction.openRequestCount)}</Badge>
      )}
      {auction.state !== 'draft' && auction.pendingCount > 0 && (
        <Badge tone="warning">{auction.pendingCount} waiting for approval</Badge>
      )}
      <Badge tone={stateTone(auction.state)}>{stateLabel(auction.state)}</Badge>
    </>
  );
  const lowApproved = !listed && open && auction.approvedCount < 3;
  const explain = auction.state === 'draft' && auction.invitedCount >= 3 && auction.approvedCount < 3;
  const notices = (
    <>
      {auction.state === 'draft' && !listed && <p className="hint">You can approve suppliers after publishing.</p>}
      {listed && auction.state === 'draft' && (
        <p className="hint">
          Publishing shows a summary to all registered sellers. {LISTED_START_RULE} Invite links are optional.
        </p>
      )}
      {listed && auction.state === 'scheduled' && auction.approvedCount < 2 && (
        <Notice tone="warning">
          <p>At least 2 approved sellers are needed by the start time, or the auction will wait for a new time.</p>
        </Notice>
      )}
      {auction.state === 'waiting' && <WaitingBanner auctionId={auction.id} onDone={() => void reload()} />}
      {naming && (
        <BusinessNameForm
          auctionId={auction.id}
          onSaved={() => {
            setNaming(false);
            void publish();
          }}
          onCancel={() => setNaming(false)}
        />
      )}
      {lowApproved && (
        <Notice tone="warning">
          <p>Warning: fewer than 3 approved sellers.</p>
          {explain && (
            <p>
              Publishing needs 3 invited sellers, but only {auction.approvedCount} approved so far. Only approved
              sellers can bid; sellers not approved by the start time cannot take part.
            </p>
          )}
        </Notice>
      )}
      {!listed && auction.state === 'draft' && auction.invitedCount < 3 && (
        <p className="hint">Invite at least 3 sellers to publish.</p>
      )}
      {changing && (
        <Notice tone="info" role="note" aria-label="Change start time">
          <form noValidate onSubmit={(event) => void saveStart(event)}>
            <Field
              label="New start time (IST)"
              name={startName}
              type="datetime-local"
              hint={`Indian time. ${listed ? LISTED_START_RULE : 'Must be in the future.'} The end time moves with it; the duration stays the same.`}
              errors={startErrors}
            />
            <div className="actions">
              <Button disabled={busy}>Save</Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setChanging(false);
                  setStartErrors({});
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        </Notice>
      )}
      {confirming && (
        <Notice tone="warning" role="alertdialog" aria-label="Confirm publish">
          <p>Only {auction.approvedCount} of your invited sellers are approved. Publish anyway?</p>
          <div className="actions">
            <Button type="button" disabled={busy} onClick={() => void publish()}>
              Publish anyway
            </Button>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </Notice>
      )}
    </>
  );
  const actions = (
    <>
      {auction.state === 'draft' && (
        <Button
          type="button"
          disabled={busy || naming || (!listed && auction.invitedCount < 3)}
          onClick={() => (!listed && auction.approvedCount < 3 ? setConfirming(true) : void publish())}
        >
          Publish
        </Button>
      )}
      {auction.state === 'draft' && !changing && (
        <Button type="button" variant="secondary" disabled={busy} onClick={() => setChanging(true)}>
          Change start time
        </Button>
      )}
      {path && (
        <ButtonLink to={path} variant="secondary">
          Manage suppliers
        </ButtonLink>
      )}
    </>
  );

  return (
    <AuctionCard
      title={path ? <Link to={path}>{auction.product}</Link> : auction.product}
      badges={badges}
      facts={[
        { label: 'Quantity', value: `${auction.qty} ${auction.unit}` },
        { label: 'Starts', value: formatIST(auction.startAt) },
        { label: 'Ends', value: formatIST(auction.endAt) },
        { label: listed ? 'Joined or invited' : 'Invited', value: auction.invitedCount, note: 'joined, or link not yet used' },
        { label: 'Approved', value: auction.approvedCount },
      ]}
      notices={notices}
      actions={actions}
    >
      <InvitePanel
        auctionId={auction.id}
        open={open}
        registeredCount={auction.registeredCount}
        unusedCount={auction.unusedCount}
        onChange={reload}
      />
      <FormError message={error} />
    </AuctionCard>
  );
}

/** Echoes a typed rupee amount in Indian grouping (NFR-10). */
function Amount({ value }: { value: string }) {
  const paise = parsePaise(value.trim());
  return paise === null ? null : <p className="amount-echo">{formatINR(paise)}</p>;
}

export function CreateAuction() {
  const navigate = useNavigate();
  const form = useSubmit();
  const [amounts, setAmounts] = useState({ ceiling: '', reserve: '', step: '' });
  const [listed, setListed] = useState(false);

  return (
    <SignedIn role="buyer">
      <PageHeader
        title="Create auction"
        description="Prices are per unit, delivered, excluding tax, in rupees."
        actions={
          <ButtonLink to="/buyer" variant="secondary">
            Back to my auctions
          </ButtonLink>
        }
      />
      <Card className="form-card">
      <form
        noValidate
        onChange={(event) => {
          const data = new FormData(event.currentTarget);
          setListed(data.get('visibility') === 'listed');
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
            visibility: value('visibility'),
          };
          void form.submit(auctionInputSchema, input, async () => {
            await api('POST', '/auctions', input);
            await navigate('/buyer');
          });
        }}
      >
        <ChoiceCards
          legend="Who can take part?"
          name="visibility"
          defaultValue="private"
          errors={form.fields}
          choices={[
            { value: 'private', title: 'Private', description: 'Only sellers you invite by link. Invite at least 3 to publish.' },
            {
              value: 'listed',
              title: 'Listed',
              description: 'Registered sellers can find it and ask to join. Must start more than 15 minutes from now.',
            },
          ]}
        />
        {listed && (
          <Notice tone="info" role="note" aria-label="What sellers can see">
            <p>
              Every registered seller can see your business name, the product, quantity, unit, start time and duration.
              Prices and delivery terms are not in the list.
            </p>
            <p>
              You approve each request. Requests close 15 minutes before the start, and at least 2 approved sellers are
              needed to start. You cannot change this choice after publishing.
            </p>
          </Notice>
        )}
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
          hint={
            listed
              ? `Indian time. ${LISTED_START_RULE} Allow extra time for sellers to ask and for you to approve.`
              : 'Indian time. Must be in the future. Bidding opens at this time.'
          }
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
        <div className="actions">
          <Button disabled={form.busy}>Save draft</Button>
        </div>
        <p className="hint">
          {listed
            ? 'After saving, publish from the auction list. You can also create invite links there.'
            : 'After saving, create invite links from the auction list, then publish.'}
        </p>
      </form>
      </Card>
    </SignedIn>
  );
}
