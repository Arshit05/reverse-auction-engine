// Home redirect and login (FR-01).
import { useEffect } from 'react';
import { Link, useNavigate } from 'react-router';
import { loginSchema } from '../../../shared/schemas.ts';
import type { Me } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { Button } from '../../components/Button.tsx';
import { EntryLayout } from '../../components/Shell.tsx';
import { Loading } from '../../components/States.tsx';
import { Field, FormError, formValues, useLoad, useSubmit } from './ui.tsx';

export function Home() {
  const navigate = useNavigate();
  const { data, error } = useLoad<Me>('/me');
  useEffect(() => {
    if (data) void navigate(`/${data.role}`, { replace: true });
  }, [data, navigate]);
  return <main id="main">{error ? <FormError message={error} /> : <Loading />}</main>;
}

export function Login() {
  const navigate = useNavigate();
  const form = useSubmit();
  return (
    <EntryLayout>
      <h1>Log in</h1>
      <p className="lede">Welcome back. Log in to see your auctions and invitations.</p>
      <form
        noValidate
        onSubmit={(event) => {
          const value = formValues(event);
          const input = { email: value('email'), password: value('password') };
          void form.submit(loginSchema, input, async () => {
            await api('POST', '/login', input);
            await navigate('/');
          });
        }}
      >
        <Field label="Email" name="email" type="email" autoComplete="username" errors={form.fields} />
        <Field label="Password" name="password" type="password" autoComplete="current-password" errors={form.fields} />
        <FormError message={form.error} />
        <Button disabled={form.busy}>Log in</Button>
      </form>
      <p className="entry__switch">
        New here? <Link to="/signup">Create an account</Link>
      </p>
    </EntryLayout>
  );
}
