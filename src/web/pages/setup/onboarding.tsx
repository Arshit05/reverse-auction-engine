// Invite acceptance and profile resubmission (FR-04, FR-62).
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { acceptInviteSchema, idSchema, inviteTokenSchema, profileSchema } from '../../../shared/schemas.ts';
import type { InviteInfo } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { errorMessage, formatIST, type FieldErrors } from './format.ts';
import { Field, FormError, formValues, SignedIn, useLoad, useSubmit } from './ui.tsx';

function ProfileFields({ errors }: { errors: FieldErrors }) {
  return (
    <>
      <Field label="Company name" name="companyName" maxLength={200} autoComplete="organization" errors={errors} />
      <Field label="GSTIN (15 characters)" name="gstin" maxLength={15} errors={errors} />
      <Field label="Contact person name" name="contactName" maxLength={100} autoComplete="name" errors={errors} />
      <Field label="Contact phone" name="contactPhone" type="tel" maxLength={15} autoComplete="tel" errors={errors} />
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

/** DPDP notice placeholder (SECURITY.md, privacy). Needs legal review before real use. */
function PrivacyNotice() {
  return (
    <aside className="notice">
      <h2>Privacy notice (PLACEHOLDER, NOT LEGAL ADVICE)</h2>
      <p>
        We collect your company name, GSTIN, contact person name, phone and email only so that you can take part in
        auctions and the buyer can verify you. The inviting buyer can see these details. The operator of this service
        can access the database. Records are kept for 3 years.
      </p>
      <p>Grievance contact: [to be added before real use].</p>
    </aside>
  );
}

export function AcceptInvite() {
  const token = inviteTokenSchema.safeParse(useParams().token);
  if (!token.success) return <FormError message={errorMessage('invalid_invite')} />;
  return <InviteForm key={token.data} token={token.data} />;
}

function InviteForm({ token }: { token: string }) {
  const navigate = useNavigate();
  const invite = useLoad<InviteInfo>(`/invites/${token}`);
  const form = useSubmit();

  if (!invite.data) return invite.error ? <FormError message={invite.error} /> : <p>Loading...</p>;
  return (
    <main id="main">
      <h1>You are invited to an auction</h1>
      <p>
        Invited by: {invite.data.buyerName}
        <br />
        Product: {invite.data.product}
        <br />
        {invite.data.qty !== undefined && (
          <>
            Quantity: {invite.data.qty} {invite.data.unit}
            <br />
          </>
        )}
        Starts: {formatIST(invite.data.startAt)}
        <br />
        Link expires: {formatIST(invite.data.expiresAt)}
      </p>
      <p>
        After you accept, the buyer must approve your company details before you can bid. Prices and the ceiling are
        shown only after approval.
      </p>
      <PrivacyNotice />
      <form
        noValidate
        onSubmit={(event) => {
          const value = formValues(event);
          const input = { email: value('email'), password: value('password'), profile: readProfile(value) };
          void form.submit(acceptInviteSchema, input, async () => {
            await api('POST', `/invites/${token}/accept`, input);
            await navigate('/seller', { replace: true });
          });
        }}
      >
        <p>New here? Choose a password. Already have a seller account? Enter its password.</p>
        <Field label="Email" name="email" type="email" autoComplete="username" errors={form.fields} />
        <Field label="Password (12 characters or more)" name="password" type="password" errors={form.fields} />
        <ProfileFields errors={form.fields} />
        <FormError message={form.error} />
        <button disabled={form.busy}>Accept invitation</button>
      </form>
    </main>
  );
}

export function ResubmitProfile() {
  const buyerId = idSchema.safeParse(useParams().buyerId);
  const form = useSubmit();
  const [done, setDone] = useState(false);

  return (
    <SignedIn role="seller">
      <h1>Resubmit company details</h1>
      <p>
        <Link to="/seller">Back to my auctions</Link>
      </p>
      {!buyerId.success && <FormError message={errorMessage('not_found')} />}
      {done && <p role="status">Details submitted. Approval status is now Pending.</p>}
      {buyerId.success && !done && (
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
          <ProfileFields errors={form.fields} />
          <FormError message={form.error} />
          <button disabled={form.busy}>Resubmit</button>
        </form>
      )}
    </SignedIn>
  );
}
