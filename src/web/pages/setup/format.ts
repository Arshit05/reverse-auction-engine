// Pure helpers for the setup pages: IST display, form validation and error text (NFR-10).
import type { z } from 'zod';
import type { ApiError, AuctionState, ErrorCode, SellerAuctionState } from '../../../shared/types.ts';

const ist = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function formatIST(iso: string): string {
  return `${ist.format(new Date(iso))} IST`;
}

/** A datetime-local value is always read as IST, whatever the browser's time zone. */
export function istInputToIso(value: string): string {
  return value ? `${value}:00+05:30` : '';
}

export type FieldErrors = Record<string, string>;

const codeMessages = new Map<string, string>([
  ['invalid_amount', 'Enter an amount above 0 in rupees, with at most 2 decimals.'],
  ['invalid_gstin', 'Enter a valid 15 character GSTIN.'],
  ['invalid_phone', 'Use digits only, with an optional leading +.'],
  ['reserve_above_ceiling', 'Reserve cannot be higher than the ceiling.'],
]);

const nameMessages = new Map<string, string>([
  ['email', 'Enter a valid email address.'],
  ['password', 'Password must be 12 to 128 characters.'],
  ['qty', 'Enter a whole number of 1 or more.'],
  ['startAt', 'Enter a start date and time in the future (IST).'],
  ['durationMin', 'Enter whole minutes from 1 to 10080 (7 days).'],
  ['product', 'Enter the product name, up to 200 characters.'],
  ['unit', 'Enter a unit, for example kg, up to 30 characters.'],
  ['deliveryTerms', 'Describe where and when you need delivery, up to 1000 characters.'],
  ['ceiling', 'Enter the highest price you would pay, in rupees.'],
  ['reserve', 'Enter an amount in rupees, or leave this empty.'],
  ['step', 'Enter the smallest allowed price drop, in rupees.'],
  ['companyName', 'Enter your company name, up to 200 characters.'],
  ['gstin', 'Enter a valid 15 character GSTIN.'],
  ['contactName', 'Enter the name of the contact person, up to 100 characters.'],
  ['contactPhone', 'Use digits only, with an optional leading +, up to 15 characters.'],
  ['reason', 'Give a reason of at least 10 characters.'],
]);

export function fieldMessage(name: string, code: string): string {
  return codeMessages.get(code) ?? nameMessages.get(name) ?? 'This entry is not valid. Correct it and try again.';
}

/** Client-side check with the shared schema. Keys are the last path segment (the input name). */
export function fieldErrors(schema: z.ZodType, input: unknown): FieldErrors {
  const result = schema.safeParse(input);
  if (result.success) return {};
  return Object.fromEntries(
    result.error.issues.map((issue) => {
      const name = String(issue.path.at(-1) ?? 'form');
      return [name, fieldMessage(name, issue.message)];
    }),
  );
}

/** Server field keys may be dotted paths ("profile.gstin"); show them against the input name. */
export function serverFieldErrors(error: ApiError): FieldErrors {
  return Object.fromEntries(
    Object.entries(error.fields ?? {}).map(([key, code]) => {
      const name = key.split('.').at(-1) ?? key;
      return [name, fieldMessage(name, code)];
    }),
  );
}

const errorMessages = new Map<ErrorCode, string>([
  ['invalid_input', 'Some entries need fixing. Look for the messages in red below the fields.'],
  ['unauthenticated', 'Please log in again.'],
  ['forbidden', 'You are not allowed to do this.'],
  ['not_found', 'Not found.'],
  ['conflict', 'This is not possible in the current state. Reload the page and check.'],
  ['invalid_credentials', 'Email or password is incorrect.'],
  ['invalid_invite', 'This invite link is not valid. Ask the buyer for a new one.'],
  ['rate_limited', 'Too many attempts. Wait a while and try again.'],
  ['payload_too_large', 'The details are too long.'],
  ['service_unavailable', 'The service is unreachable. Try again.'],
]);

export function errorMessage(code: ErrorCode): string {
  return errorMessages.get(code) ?? 'Something went wrong. Try again.';
}

const stateLabels = new Map<AuctionState | SellerAuctionState, string>([
  ['draft', 'Draft'],
  ['scheduled', 'Scheduled'],
  ['live', 'Live'],
  ['closed', 'Closed'],
  ['cancelled', 'Cancelled'],
  ['awarded', 'Awarded'],
  ['no_bids', 'No Bids'],
  ['reserve_not_met', 'Reserve Price Not Met'],
  ['closed_no_winner', 'Closed, no winner'],
]);

export function stateLabel(state: AuctionState | SellerAuctionState): string {
  return stateLabels.get(state) ?? state;
}

/** Live room before the end, result view afterwards; drafts have neither. */
export function auctionPath(role: 'buyer' | 'seller', id: string, state: AuctionState | SellerAuctionState): string | null {
  if (state === 'draft') return null;
  const view = state === 'scheduled' || state === 'live' ? 'live' : 'result';
  return `/${role}/auctions/${encodeURIComponent(id)}/${view}`;
}
