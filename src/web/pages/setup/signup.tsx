// Self sign-up for buyers and sellers (FR-63). Auto-login on success, then the role home page.
import { Link, useNavigate } from 'react-router';
import { signupSchema } from '../../../shared/schemas.ts';
import { api } from '../../api.ts';
import { Button } from '../../components/Button.tsx';
import { ChoiceCards } from '../../components/Field.tsx';
import { EntryLayout } from '../../components/Shell.tsx';
import { PrivacyNotice, TermsNotice } from './notices.tsx';
import { Field, FormError, formValues, useSubmit } from './ui.tsx';

export function Signup() {
  const navigate = useNavigate();
  const form = useSubmit();
  return (
    <EntryLayout>
      <h1>Create an account</h1>
      <p className="lede">It takes a minute. Tell us how you will use Dippr.</p>
      <form
        noValidate
        onSubmit={(event) => {
          const value = formValues(event);
          const input = {
            email: value('email'), password: value('password'), role: value('role'), acceptNotice: value('acceptNotice') === 'on',
          };
          void form.submit(signupSchema, input, async () => {
            await api('POST', '/signup', input);
            await navigate('/', { replace: true }); // Home sends each role to its page
          });
        }}
      >
        <ChoiceCards
          legend="I am a"
          name="role"
          defaultValue="seller"
          errors={form.fields}
          choices={[
            { value: 'seller', title: 'Seller', description: 'I respond to invitations and place bids.' },
            { value: 'buyer', title: 'Buyer', description: 'I run auctions and invite suppliers.' },
          ]}
        />
        <Field label="Email" name="email" type="email" autoComplete="username" errors={form.fields} />
        <Field
          label="Password (12 characters or more)" name="password" type="password" autoComplete="new-password"
          errors={form.fields}
        />
        <TermsNotice />
        <PrivacyNotice />
        <Field label="I accept the terms and the data protection notice" name="acceptNotice" type="checkbox" errors={form.fields} />
        <FormError message={form.error} />
        <Button disabled={form.busy}>Create account</Button>
      </form>
      <p className="entry__switch">
        Already have an account? <Link to="/login">Log in</Link>
      </p>
    </EntryLayout>
  );
}
