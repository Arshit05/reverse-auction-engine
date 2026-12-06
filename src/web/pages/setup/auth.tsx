// Home redirect and login (FR-01).
import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { loginSchema } from '../../../shared/schemas.ts';
import type { Me } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { Field, FormError, formValues, useLoad, useSubmit } from './ui.tsx';

export function Home() {
  const navigate = useNavigate();
  const { data, error } = useLoad<Me>('/me');
  useEffect(() => {
    if (data) void navigate(`/${data.role}`, { replace: true });
  }, [data, navigate]);
  return error ? <FormError message={error} /> : <p>Loading...</p>;
}

export function Login() {
  const navigate = useNavigate();
  const form = useSubmit();
  return (
    <main id="main">
      <h1>Log in</h1>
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
        <button disabled={form.busy}>Log in</button>
      </form>
    </main>
  );
}
