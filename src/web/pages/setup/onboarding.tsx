// Invite acceptance and profile resubmission (FR-04, FR-62).
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { acceptInviteSchema, claimInviteSchema, idSchema, inviteTokenSchema, loginSchema, profileSchema } from '../../../shared/schemas.ts';
import type { InviteInfo, LatestProfile, Me } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { Button, ButtonLink } from '../../components/Button.tsx';
import { Card } from '../../components/Card.tsx';
import { KeyFacts } from '../../components/KeyFacts.tsx';
import { Notice } from '../../components/Notice.tsx';
import { PageHeader } from '../../components/PageHeader.tsx';
import { EntryLayout } from '../../components/Shell.tsx';
import { Loading } from '../../components/States.tsx';
import { errorMessage, type FieldErrors } from './format.ts';
import { PrivacyNotice } from './notices.tsx';
import { Field, FormError, formValues, SignedIn, useLoad, useSubmit } from './ui.tsx';

function ProfileFields({ errors, initial }: { errors: FieldErrors; initial?: Record<string, string> }) {
  return (
    <>
      <Field label="Company name" name="companyName" defaultValue={initial?.companyName} maxLength={200} autoComplete="organization" errors={errors} />
      <Field label="GSTIN (15 characters)" name="gstin" defaultValue={initial?.gstin} maxLength={15} errors={errors} />
      <Field label="Contact person name" name="contactName" defaultValue={initial?.contactName} maxLength={100} autoComplete="name" errors={errors} />
      <Field label="Contact phone" name="contactPhone" defaultValue={initial?.contactPhone} type="tel" maxLength={15} autoComplete="tel" errors={errors} />
    </>
  );
}

function readProfile(value: (name: string) => string) {
  return {
    companyName: value('companyName'),
    gstin: value('gstin'),
    contactName: value('contactName'),
    contactPhone: value('contactPhone'),
  };
}

export function AcceptInvite() {
  const token = inviteTokenSchema.safeParse(useParams().token);
  if (!token.success) return <InviteUnavailable message={errorMessage('invalid_invite')} />;
  return <InviteForm key={token.data} token={token.data} />;
}

function InviteUnavailable({ message }: { message: string }) {
  return (
    <EntryLayout>
      <h1>Invitation unavailable</h1>
      <FormError message={message} />
      <p className="entry__switch">
        <Link to="/login">Log in</Link>
      </p>
    </EntryLayout>
  );
}

/** Session state of the visitor: unknown, signed out, or signed in. Never redirects (the invite stays on screen). */
function useSession() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    api<Me>('GET', '/me').then(
      (m) => live && setMe(m),
      () => live && setMe(null),
    );
    return () => {
      live = false;
    };
  }, []);
  return { me, setMe };
}

/** Only product, quantity, unit and the buyer name: nothing else is public (FR-64). Plain text only (SEC-044). */
function InviteSummary({ info }: { info: InviteInfo }) {
  return (
    <>
      <h1>You are invited to an auction</h1>
      <KeyFacts
        facts={[
          { label: 'Invited by', value: info.buyerName },
          { label: 'Product', value: info.product },
          { label: 'Quantity', value: `${info.qty} ${info.unit}` },
        ]}
      />
      <p>
        After you accept, the buyer must approve your company details before you can bid. Prices and the ceiling are
        shown only after approval.
      </p>
    </>
  );
}

/** SEC-088: always shown; the checkbox is unticked by default and checked again by the server. */
function ConsentBlock({ info, errors }: { info: InviteInfo; errors: FieldErrors }) {
  return (
    <>
      <Notice tone="warning" role="note">
        This buyer has not been verified by the platform. Your company details (company, GSTIN, contact) will be shared
        only with this buyer.
        {info.buyerSelfRegistered && ' This buyer created their own account.'}
      </Notice>
      <Field label="I agree to share my company details with this buyer" name="consent" type="checkbox" errors={errors} />
    </>
  );
}

function InviteForm({ token }: { token: string }) {
  const invite = useLoad<InviteInfo>(`/invites/${token}`);
  const { me, setMe } = useSession();
  const [mode, setMode] = useState<'choose' | 'login' | 'create'>('choose');

  if (!invite.data) return invite.error ? <InviteUnavailable message={invite.error} /> : <EntryLayout><Loading /></EntryLayout>;
  if (me === undefined) return <EntryLayout><Loading /></EntryLayout>;
  const info = invite.data;
  return (
    <EntryLayout>
      <InviteSummary info={info} />
      <PrivacyNotice />
      {me?.role === 'buyer' && (
        <>
          <FormError message={errorMessage('buyer_cannot_accept')} />
          <ButtonLink to="/buyer" variant="secondary">
            Go to your buyer home
          </ButtonLink>
        </>
      )}
      {me?.role === 'seller' && <ClaimForm token={token} info={info} />}
      {me === null && mode === 'choose' && (
        <div className="actions">
          <Button type="button" onClick={() => setMode('create')}>
            Create account
          </Button>
          <Button type="button" variant="secondary" onClick={() => setMode('login')}>
            Log in
          </Button>
        </div>
      )}
      {me === null && mode === 'login' && (
        <LoginStep onSignedIn={setMe} onCreate={() => setMode('create')} />
      )}
      {me === null && mode === 'create' && (
        <CreateForm token={token} info={info} onLogin={() => setMode('login')} />
      )}
    </EntryLayout>
  );
}

/** Log in here so the invite page stays open; the token is consumed only later, by the claim (SEC-086). */
function LoginStep({ onSignedIn, onCreate }: { onSignedIn: (me: Me) => void; onCreate: () => void }) {
  const form = useSubmit();
  return (
    <form
      noValidate
      onSubmit={(event) => {
        const value = formValues(event);
        const input = { email: value('email'), password: value('password') };
        void form.submit(loginSchema, input, async () => {
          await api('POST', '/login', input);
          onSignedIn(await api<Me>('GET', '/me'));
        });
      }}
    >
      <h2>Log in</h2>
      <Field label="Email" name="email" type="email" autoComplete="username" errors={form.fields} />
      <Field label="Password" name="password" type="password" autoComplete="current-password" errors={form.fields} />
      <FormError message={form.error} />
      <div className="actions">
        <Button disabled={form.busy}>Log in</Button>
        <Button type="button" variant="secondary" onClick={onCreate}>
          Create account instead
        </Button>
      </div>
    </form>
  );
}

/** Signed-in seller: details pre-filled from the latest profile (SEC-086d), then claim. */
function ClaimForm({ token, info }: { token: string; info: InviteInfo }) {
  const navigate = useNavigate();
  const form = useSubmit();
  const [latest, setLatest] = useState<LatestProfile | null>(null);
  useEffect(() => {
    let live = true;
    api<LatestProfile>('GET', '/profile/latest').then(
      (r) => live && setLatest(r),
      () => live && setLatest({ profile: null }), // pre-fill is optional
    );
    return () => {
      live = false;
    };
  }, []);
  if (!latest) return <Loading />;
  return (
    <form
      noValidate
      onSubmit={(event) => {
        const value = formValues(event);
        const input = { profile: readProfile(value), consent: value('consent') === 'on' };
        void form.submit(claimInviteSchema, input, async () => {
          await api('POST', `/invites/${token}/claim`, input);
          await navigate('/seller', { replace: true });
        });
      }}
    >
      <h2>Your company details</h2>
      <ProfileFields errors={form.fields} initial={latest.profile ?? undefined} />
      <ConsentBlock info={info} errors={form.fields} />
      <FormError message={form.error} />
      <div className="actions">
        <Button disabled={form.busy}>Accept invitation</Button>
      </div>
    </form>
  );
}

/** Not signed in, new account (or an existing seller who prefers to enter the password here). */
function CreateForm({ token, info, onLogin }: { token: string; info: InviteInfo; onLogin: () => void }) {
  const navigate = useNavigate();
  const form = useSubmit();
  return (
    <form
      noValidate
      onSubmit={(event) => {
        const value = formValues(event);
        const input = {
          email: value('email'), password: value('password'), profile: readProfile(value), consent: value('consent') === 'on',
        };
        void form.submit(acceptInviteSchema, input, async () => {
          await api('POST', `/invites/${token}/accept`, input);
          await navigate('/seller', { replace: true });
        });
      }}
    >
      <h2>Create a seller account</h2>
      <Field label="Email" name="email" type="email" autoComplete="username" errors={form.fields} />
      <Field label="Password (12 characters or more)" name="password" type="password" autoComplete="new-password" errors={form.fields} />
      <ProfileFields errors={form.fields} />
      <ConsentBlock info={info} errors={form.fields} />
      <FormError message={form.error} />
      <div className="actions">
        <Button disabled={form.busy}>Create account and accept</Button>
        <Button type="button" variant="secondary" onClick={onLogin}>
          I already have an account
        </Button>
      </div>
    </form>
  );
}

export function ResubmitProfile() {
  return (
    <SignedIn role="seller">
      <ResubmitForm />
    </SignedIn>
  );
}

function ResubmitForm() {
  const buyerId = idSchema.safeParse(useParams().buyerId);
  const form = useSubmit();
  const [done, setDone] = useState(false);
  const [latest, setLatest] = useState<LatestProfile | null>(null);
  useEffect(() => {
    let live = true;
    api<LatestProfile>('GET', '/profile/latest').then(
      (r) => live && setLatest(r),
      () => live && setLatest({ profile: null }), // pre-fill is optional
    );
    return () => {
      live = false;
    };
  }, []);

  return (
    <>
      <PageHeader
        title="Resubmit company details"
        description="The buyer who invited you reviews these details again before you can bid."
        actions={
          <ButtonLink to="/seller" variant="secondary">
            Back to my auctions
          </ButtonLink>
        }
      />
      {!buyerId.success && <FormError message={errorMessage('not_found')} />}
      {done && <Notice role="status">Details submitted. Approval status is now Pending.</Notice>}
      {buyerId.success && !done && !latest && <Loading />}
      {buyerId.success && !done && latest && (
        <Card className="form-card">
          <form
            noValidate
            onSubmit={(event) => {
              const input = readProfile(formValues(event));
              void form.submit(profileSchema, input, async () => {
                await api('PUT', `/profile/${buyerId.data}`, input);
                setDone(true);
              });
            }}
          >
            <ProfileFields errors={form.fields} initial={latest.profile ?? undefined} />
            <FormError message={form.error} />
            <div className="actions">
              <Button disabled={form.busy}>Resubmit</Button>
            </div>
          </form>
        </Card>
      )}
    </>
  );
}
