// Buyer pieces for listed auctions (rev 9): business name, new start time and join requests.
// Output is escaped by React only (SEC-044); the server decides what is allowed (SEC-099, SEC-106).
import { useEffect, useRef, useState } from 'react';
import { accountUpdateSchema, rejectRequestSchema, startTimeSchema } from '../../../shared/schemas.ts';
import type { AuctionState, BuyerJoinRequest, BuyerJoinRequestList } from '../../../shared/types.ts';
import { api, ApiRequestError } from '../../api.ts';
import { Button } from '../../components/Button.tsx';
import { useNotificationSignal } from '../../components/Notifications.tsx';
import { KeyFacts } from '../../components/KeyFacts.tsx';
import { Notice } from '../../components/Notice.tsx';
import { formatIST, serverFieldErrors, startTimeRequest, type FieldErrors } from './format.ts';
import { canDecide, LISTED_START_RULE, requestNotes, requestsReloadKey, requestStatusLabel } from './listed-format.ts';
import { caughtMessage, Field, FormError, formValues, useLoad, useOnChange, useSubmit } from './ui.tsx';

const auctionBase = (auctionId: string) => `/auctions/${encodeURIComponent(auctionId)}`;

/** FR-74: asked for at publish time when the buyer has no business name yet. */
export function BusinessNameForm(props: { auctionId: string; onSaved: () => void; onCancel: () => void }) {
  const form = useSubmit();
  const name = `displayName-${props.auctionId}`;
  const message = form.fields.displayName;
  return (
    <Notice tone="info" role="note" aria-label="Add your business name">
      <form
        noValidate
        onSubmit={(event) => {
          const input = { displayName: formValues(event)(name) };
          void form.submit(accountUpdateSchema, input, async () => {
            await api('PATCH', '/account', input);
            props.onSaved();
          });
        }}
      >
        <Field
          label="Your business name"
          autoFocus // the Publish button that opened this is now disabled
          name={name}
          maxLength={80}
          hint="Needed to publish a listed auction. Sellers see this name, marked as not verified by Dippr. They never see your email."
          errors={message ? { [name]: message } : {}}
        />
        <FormError message={form.error} />
        <div className="actions">
          <Button disabled={form.busy}>Save name and publish</Button>
          <Button type="button" variant="secondary" disabled={form.busy} onClick={props.onCancel}>
            Not now
          </Button>
        </div>
      </form>
    </Notice>
  );
}

/** FR-78: the auction did not start for lack of approved sellers; the buyer picks a new start. */
export function WaitingBanner({ auctionId, onDone }: { auctionId: string; onDone: () => void }) {
  const [choosing, setChoosing] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false); // focus returns to the opener
  const name = `reschedule-${auctionId}`;

  async function save(value: string) {
    const request = startTimeRequest(value, startTimeSchema, name);
    if ('errors' in request) return setErrors(request.errors);
    setErrors({});
    setError('');
    setBusy(true);
    try {
      await api('POST', `${auctionBase(auctionId)}/reschedule`, request.body);
      setChoosing(false);
      onDone();
    } catch (e) {
      const fields = e instanceof ApiRequestError ? serverFieldErrors(e.body) : {};
      if (fields.startAt) setErrors({ [name]: fields.startAt });
      else setError(caughtMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Notice tone="warning" title="Waiting for a new start time">
      <p>
        The auction did not start because fewer than 2 sellers were approved. Approvals you gave are kept. Choose a
        new time, then approve more sellers.
      </p>
      {choosing ? (
        <form
          noValidate
          onSubmit={(event) => {
            void save(formValues(event)(name));
          }}
        >
          <Field
            label="New start time (IST)"
            autoFocus
            name={name}
            type="datetime-local"
            hint={`Indian time. ${LISTED_START_RULE} The duration stays the same.`}
            errors={errors}
          />
          <div className="actions">
            <Button disabled={busy}>Save new time</Button>
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setChoosing(false);
                setDismissed(true);
                setErrors({});
              }}
            >
              Not now
            </Button>
          </div>
        </form>
      ) : (
        <div className="actions">
          <Button type="button" autoFocus={dismissed} onClick={() => setChoosing(true)}>
            Choose new time
          </Button>
        </div>
      )}
      <FormError message={error} />
    </Notice>
  );
}

type PanelProps = {
  auctionId: string;
  state: AuctionState;
  approvedCount: number;
  live: boolean;
  onDecided: () => void;
};

/** FR-77: who is asking to join, with approve and reject. Requests close 15 minutes before the start. */
export function RequestsPanel({ auctionId, state, approvedCount, live, onDecided }: PanelProps) {
  const { data, error, reload } = useLoad<BuyerJoinRequestList>(`${auctionBase(auctionId)}/requests`);
  const newRequest = useNotificationSignal(['join_request_received'], auctionId);
  // Never on every room update: each bid would cost the buyer one of their API calls (SEC-046).
  useOnChange(requestsReloadKey(state, approvedCount, newRequest), reload);
  useEffect(() => {
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [reload]);

  const decided = () => {
    void reload();
    onDecided();
  };

  return (
    <section>
      <h2>Join requests</h2>
      <p className="hint">
        Approval is for this auction only and cannot be undone. GSTIN is checked for format only, so check each company
        yourself. Requests close 15 minutes before the start.
      </p>
      <div className="actions">
        <Button type="button" variant="secondary" onClick={() => void reload()}>
          Check for new requests
        </Button>
      </div>
      <FormError message={error} />
      {data?.requests.length === 0 && <p>No requests yet.</p>}
      {data?.requests.map((request) => (
        <JoinRequestCard
          key={request.id}
          auctionId={auctionId}
          request={request}
          open={canDecide(state)}
          live={live}
          onDecided={decided}
        />
      ))}
    </section>
  );
}

function JoinRequestCard({ auctionId, request, open, live, onDecided }: {
  auctionId: string; request: BuyerJoinRequest; open: boolean; live: boolean; onDecided: () => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { profile } = request;
  const base = `${auctionBase(auctionId)}/requests/${encodeURIComponent(request.id)}`;
  const reasonId = `request-reason-${request.id}`;
  const disabled = !live || busy;
  const heading = useRef<HTMLHeadingElement>(null);

  async function decide(action: 'approve' | 'reject', body: unknown) {
    setBusy(true);
    setError('');
    try {
      await api('POST', `${base}/${action}`, body);
    } catch (e) {
      setError(caughtMessage(e));
    } finally {
      setBusy(false);
      heading.current?.focus(); // the pressed button goes away; keep the keyboard on this card
      onDecided(); // also after a 409, so the card shows what really happened
    }
  }

  return (
    <div className="notice join-request">
      <h3 ref={heading} tabIndex={-1}>
        {profile.companyName}
      </h3>
      <p>{requestStatusLabel(request)}</p>
      <KeyFacts
        facts={[
          { label: 'GSTIN', value: profile.gstin },
          { label: 'Contact', value: profile.contactName },
          { label: 'Phone', value: profile.contactPhone },
          { label: 'Asked on', value: formatIST(request.createdAt) },
        ]}
      />
      {requestNotes(request).map((note) => (
        <p key={note}>{note}</p>
      ))}
      {request.rejectReason && <p>Your reason: {request.rejectReason}</p>}
      {request.status === 'requested' && open && (
        <>
          <div className="actions">
            <Button type="button" disabled={disabled} onClick={() => void decide('approve', {})}>
              Approve request from {profile.companyName}
            </Button>
          </div>
          <form
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!rejectRequestSchema.safeParse({ reason }).success) {
                return setError('Write a reason of 10 to 500 characters.');
              }
              void decide('reject', { reason });
            }}
          >
            <div className="field">
              <label htmlFor={reasonId}>Reason for rejection (the seller sees it)</label>
              <input id={reasonId} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
            </div>
            <Button variant="danger" disabled={disabled}>
              Reject request from {profile.companyName}
            </Button>
          </form>
        </>
      )}
      <FormError message={error} />
    </div>
  );
}
