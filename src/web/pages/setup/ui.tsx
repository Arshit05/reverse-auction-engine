// Small shared pieces for the setup pages. Output is escaped by React only (SEC-044).
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import type { z } from 'zod';
import type { Me, Role } from '../../../shared/types.ts';
import { api, ApiRequestError, errorCode } from '../../api.ts';
import { Field } from '../../components/Field.tsx';
import { Notice } from '../../components/Notice.tsx';
import { Loading } from '../../components/States.tsx';
import { useShellAccount } from '../../components/Shell.tsx';
import { errorMessage, fieldErrors, serverFieldErrors, type FieldErrors } from './format.ts';

// Kept here so existing page imports keep working; the helper now lives in api.ts (shared with the app shell).
export { errorCode, Field };

/** Friendly text for any caught error, using the server message where it is exact (cap errors). */
export function caughtMessage(error: unknown): string {
  return errorMessage(errorCode(error), error instanceof ApiRequestError ? error.body.message : undefined);
}

/** Validates with the shared schema, then sends; collects field and form errors. */
export function useSubmit() {
  const [fields, setFields] = useState<FieldErrors>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(schema: z.ZodType, input: unknown, send: () => Promise<unknown>) {
    const invalid = fieldErrors(schema, input);
    setFields(invalid);
    setError('');
    if (Object.keys(invalid).length > 0) {
      setError(errorMessage('invalid_input'));
      return;
    }
    setBusy(true);
    try {
      await send();
    } catch (e) {
      if (e instanceof ApiRequestError) setFields(serverFieldErrors(e.body));
      setError(caughtMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return { fields, error, busy, submit };
}

export function formValues(event: FormEvent<HTMLFormElement>): (name: string) => string {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  return (name) => String(data.get(name) ?? '');
}

export function FormError({ message }: { message: string }) {
  return message ? (
    <p role="alert" className="error form-error">
      <span className="visually-hidden">Error: </span>
      {message}
    </p>
  ) : null;
}

/** Loads GET data; an expired or missing session goes to the login page. Not `wanted` yet: no request. */
export function useLoad<T>(path: string, wanted = true) {
  const navigate = useNavigate();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const latest = useRef(0);
  const reload = useCallback(async () => {
    // Overlapping reloads can resolve out of order; only the newest request may set state.
    const ticket = ++latest.current;
    try {
      const result = await api<T>('GET', path);
      if (ticket !== latest.current) return;
      setData(result);
      setError('');
    } catch (e) {
      if (ticket !== latest.current) return;
      if (errorCode(e) === 'unauthenticated') await navigate('/login', { replace: true });
      else setError(errorMessage(errorCode(e)));
    }
  }, [path, navigate]);
  useEffect(() => {
    // State is only set after the request resolves.
    if (wanted) void reload();
  }, [wanted, reload]);
  return { data, error, reload };
}

/** Runs `run` when `key` differs from what it was: not on mount, where the data has just been loaded. */
export function useOnChange(key: string, run: () => unknown) {
  const seen = useRef(key);
  useEffect(() => {
    if (seen.current === key) return;
    seen.current = key;
    void run();
  }, [key, run]);
}

/**
 * Role check for signed-in pages; the app shell header shows the account, nav and Log out.
 * The server remains the authority (SEC-010).
 */
export function SignedIn({ role, children }: { role: Role; children: ReactNode }) {
  const me = useLoad<Me>('/me');
  useShellAccount(me.data ? { email: me.data.email, role: me.data.role } : null);

  if (!me.data) {
    return <main id="main">{me.error ? <FormError message={me.error} /> : <Loading />}</main>;
  }
  if (me.data.role !== role) {
    return (
      <main id="main">
        <Notice tone="warning" role="alert">
          This page is not for your account. <Link to="/">Go to your home page</Link>
        </Notice>
      </main>
    );
  }
  return <main id="main">{children}</main>;
}
