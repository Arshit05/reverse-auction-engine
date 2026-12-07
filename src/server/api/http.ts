// Small helpers shared by the T05 routers: zod parsing with field errors and generic error replies.
import type { Response } from 'express';
import type { z } from 'zod';
import type { ApiError, ErrorCode, IsoTime } from '../../shared/types.ts';

const CODE = /^[a-z][a-z_]{0,39}$/;

/**
 * Field errors keyed by input name or dotted path ("profile.gstin").
 * Values are short codes: our own custom messages, else the zod issue code (never free text).
 */
export function toFieldErrors(error: z.ZodError): Record<string, string> {
  const fields = new Map<string, string>();
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : 'form';
    if (!fields.has(key)) fields.set(key, CODE.test(issue.message) ? issue.message : issue.code);
  }
  return Object.fromEntries(fields);
}

export type Parsed<T> = { ok: true; data: T } | { ok: false; error: ApiError };

export function parseInput<S extends z.ZodType>(schema: S, input: unknown): Parsed<z.output<S>> {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, data: result.data };
  return { ok: false, error: { error: 'invalid_input', fields: toFieldErrors(result.error) } };
}

const STATUS = new Map<ErrorCode, number>(Object.entries({
  invalid_input: 400,
  unauthenticated: 401,
  invalid_credentials: 401,
  forbidden: 403,
  buyer_cannot_accept: 403,
  not_found: 404,
  invalid_invite: 404,
  conflict: 409,
  email_taken: 409,
  invite_cap: 409,
  draft_cap: 409,
  display_name_required: 409,
  display_name_taken: 409,
  listed_cap: 409,
  requests_closed: 409,
  already_requested: 409,
  already_invited: 409,
  requests_full: 409,
  already_decided: 409,
  decision_closed: 409,
  already_signed_in: 409,
  payload_too_large: 413,
  rate_limited: 429,
  internal_error: 500,
  service_unavailable: 503,
} satisfies Record<ErrorCode, number>) as [ErrorCode, number][]);

export function sendError(res: Response, error: ErrorCode, fields?: Record<string, string>, message?: string): void {
  const body: ApiError = { error, ...(fields && { fields }), ...(message && { message }) };
  res.status(STATUS.get(error) ?? 500).json(body);
}

export function iso(value: Date): IsoTime {
  return value.toISOString();
}
