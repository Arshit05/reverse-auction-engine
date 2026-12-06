// Small shared pieces for the setup pages. Output is escaped by React only (SEC-044).
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import type { z } from 'zod';
import type { ErrorCode, Me, Role } from '../../../shared/types.ts';
import { api, ApiRequestError } from '../../api.ts';
import { errorMessage, fieldErrors, serverFieldErrors, type FieldErrors } from './format.ts';

export function errorCode(error: unknown): ErrorCode {
  return error instanceof ApiRequestError ? error.body.error : 'internal_error';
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
      setError(errorMessage(errorCode(e)));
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

export function Field(props: {
  label: string;
  name: string;
  errors: FieldErrors;
  type?: string;
  autoComplete?: string;
  maxLength?: number;
  inputMode?: 'decimal' | 'numeric';
  multiline?: boolean;
  optional?: boolean;
  hint?: string;
}) {
  const { label, name, errors, multiline, optional, hint, ...input } = props;
  const message = new Map(Object.entries(errors)).get(name);
  const shared = {
    id: name,
    name,
    required: !optional,
    'aria-invalid': message ? true : undefined,
    'aria-describedby': [hint ? `${name}-hint` : '', message ? `${name}-error` : ''].filter(Boolean).join(' ') || undefined,
  };
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      {hint && (
        <span id={`${name}-hint`} className="hint">
          {hint}
        </span>
      )}
      {multiline ? <textarea {...shared} maxLength={input.maxLength} /> : <input {...shared} {...input} />}
      {message && (
        <span id={`${name}-error`} className="error">
          {message}
        </span>
      )}
    </div>
  );
}

export function FormError({ message }: { message: string }) {
  return message ? (
    <p role="alert" className="error">
      {message}
    </p>
  ) : null;
}

/** Loads GET data; an expired or missing session goes to the login page. */
export function useLoad<T>(path: string) {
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
    void reload();
  }, [reload]);
  return { data, error, reload };
}

/** Header and role check for signed-in pages. The server remains the authority (SEC-010). */
export function SignedIn({ role, children }: { role: Role; children: ReactNode }) {
  const navigate = useNavigate();
  const me = useLoad<Me>('/me');
  const [logoutError, setLogoutError] = useState('');

  async function logout() {
    try {
      await api('POST', '/logout');
      await navigate('/login', { replace: true });
    } catch (e) {
      setLogoutError(errorMessage(errorCode(e)));
    }
  }

  if (!me.data) return me.error ? <FormError message={me.error} /> : <p>Loading...</p>;
  if (me.data.role !== role) {
    return (
      <p>
        This page is not for your account. <Link to="/">Go to your home page</Link>
      </p>
    );
  }
  return (
    <main id="main">
      <header>
        <span>Signed in as {me.data.email}</span>{' '}
        <button type="button" onClick={() => void logout()}>
          Log out
        </button>
        <FormError message={logoutError} />
      </header>
      {children}
    </main>
  );
}
