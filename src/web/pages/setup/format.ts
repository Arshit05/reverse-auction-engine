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

/** Form logic of "Change start time": the PATCH body, or the error text to show under the input. */
export function startTimeRequest(
  value: string,
  schema: z.ZodType,
  name: string,
): { body: { startAt: string } } | { errors: FieldErrors } {
  const body = { startAt: istInputToIso(value) };
  const invalid = fieldErrors(schema, body);
  return Object.keys(invalid).length > 0 ? { errors: { [name]: invalid.startAt ?? '' } } : { body };
}

const codeMessages = new Map<string, string>([
  ['invalid_amount', 'Enter an amount above 0 in rupees, with at most 2 decimals.'],
  ['invalid_gstin', 'Enter a valid 15 character GSTIN.'],
  ['invalid_phone', 'Use digits only, with an optional leading +.'],
  ['too_short', 'Use at least 12 characters.'],
  ['too_long', 'Use at most 128 characters.'],
  ['too_common', 'This password is too common. Choose a less guessable one.'],
  ['same_as_email', 'The password must not be your email address.'],
  ['reserve_above_ceiling', 'Reserve cannot be higher than the ceiling.'],
  ['start_in_past', 'The start time has already passed. Choose a start time in the future (IST).'],
  ['too_few_invites', 'Invite at least 3 sellers before publishing.'],
  ['start_too_soon', 'Choose a start time more than 15 minutes from now (IST).'],
  ['invalid_characters', 'Remove hidden or control characters.'],
  ['invalid_at_sign', 'Do not use @ or an email address.'],
  ['invalid_length', 'Enter 1 to 80 characters.'],
  ['reason_length', 'Give a reason of 10 to 500 characters.'],
  ['profile_required', 'Enter your company details.'],
]);

/** Publish has no form fields; its field errors are shown as text on the auction card. */
export function publishErrorMessage(error: ApiError): string | null {
  const entries = Object.entries(error.fields ?? {});
  if (entries.length === 0) return null;
  return entries
    .map(([key, code]) => {
      if (code === 'start_in_past') {
        return 'The start time has already passed. Use Change start time, or create a new auction.';
      }
      if (code === 'start_too_soon') {
        return 'A listed auction must start more than 15 minutes from now. Use Change start time, then publish again.';
      }
      return fieldMessage(key.split('.').at(-1) ?? key, code);
    })
    .join(' ');
}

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
  ['acceptNotice', 'Tick the box to accept the terms and the data protection notice.'],
  ['consent', 'Tick the box to share your company details with this buyer.'],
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
  ['email_taken', 'This email is already registered. Log in.'],
  ['already_signed_in', 'You are already signed in. Log out first to create another account.'],
  ['invalid_credentials', 'Email or password is incorrect.'],
  ['buyer_cannot_accept', 'Buyer accounts cannot accept invites. Use a seller account.'],
  ['invalid_invite', 'This invite link is not valid. Ask the buyer for a new one.'],
  ['draft_cap', 'You have reached the limit of draft auctions. Publish or cancel one before creating another.'],
  ['invite_cap', 'You have reached the limit of unused invite links. Revoke some or wait for them to be used or to expire.'],
  ['display_name_required', 'Add your business name before publishing a listed auction.'],
  ['display_name_taken', 'Another buyer already uses this business name. Choose a different one.'],
  ['listed_cap', 'You have reached the limit of listed auctions waiting to start.'],
  ['requests_closed', 'Requests for this auction are closed.'],
  ['already_requested', 'You have already asked to join this auction.'],
  ['already_invited', 'You are already invited to this auction. Find it under your invitations.'],
  ['requests_full', 'This auction is not accepting more requests.'],
  ['already_decided', 'This request was already decided.'],
  ['decision_closed', 'You can no longer decide this request: the auction is starting or has started.'],
  ['rate_limited', 'Too many attempts. Wait a while and try again.'],
  ['payload_too_large', 'The details are too long.'],
  ['service_unavailable', 'The service is unreachable. Try again.'],
]);

const serverMessageCodes = new Set<string>(['draft_cap', 'invite_cap', 'listed_cap', 'requests_full']);

/** For cap errors the server message is exact (it names the limit), so it wins over the generic text. */
export function errorMessage(code: ErrorCode, serverMessage?: string): string {
  if (serverMessage && serverMessageCodes.has(code)) return serverMessage;
  return errorMessages.get(code) ?? 'Something went wrong. Try again.';
}

const stateLabels = new Map<AuctionState | SellerAuctionState, string>([
  ['draft', 'Draft'],
  ['scheduled', 'Scheduled'],
  ['live', 'Live'],
  ['waiting', 'Waiting for a new start time'],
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

/** Live room before the end (also while waiting for a new start), result view afterwards; drafts have neither. */
export function auctionPath(role: 'buyer' | 'seller', id: string, state: AuctionState | SellerAuctionState): string | null {
  if (state === 'draft') return null;
  const view = state === 'scheduled' || state === 'live' || state === 'waiting' ? 'live' : 'result';
  return `/${role}/auctions/${encodeURIComponent(id)}/${view}`;
}
