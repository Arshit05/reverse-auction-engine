// Minimal same-origin JSON helper (T09 extends). State-changing calls send JSON (SEC-015).
import type { ApiError, ErrorCode } from '../shared/types.ts';

export class ApiRequestError extends Error {
  readonly status: number;
  readonly body: ApiError;
  constructor(status: number, body: ApiError) {
    super(body.error);
    this.status = status;
    this.body = body;
  }
}

/** The server's error code, or a generic one for anything unexpected (never raw details). */
export function errorCode(error: unknown): ErrorCode {
  return error instanceof ApiRequestError ? error.body.error : 'internal_error';
}

export async function api<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  }).catch(() => {
    throw new ApiRequestError(0, { error: 'service_unavailable' });
  });
  const data: unknown = await response.json().catch(() => ({ error: 'internal_error' }));
  if (!response.ok) throw new ApiRequestError(response.status, data as ApiError);
  return data as T;
}
