// Request and socket payload schemas (SEC-040, SEC-047). Strict: unknown keys are rejected.
// Money arrives as a rupee string and is converted to integer paise here.
import { z } from 'zod';
import { parsePaise } from './money.ts';

export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

const text = (max: number) => z.string().trim().min(1).max(max);
const reason = z.string().trim().min(10).max(500);
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));

export const idSchema = z.uuid();
export const moneySchema = z.string().max(20).transform((value, ctx) => {
  const paise = parsePaise(value);
  if (paise === null) {
    ctx.addIssue({ code: 'custom', message: 'invalid_amount' });
    return z.NEVER;
  }
  return paise;
});
export const inviteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const loginSchema = z.strictObject({ email, password: z.string().min(1).max(PASSWORD_MAX) });

/** Version of the T&C and data-protection notice shown at sign-up; stored in the audit event (SEC-080). */
export const SIGNUP_NOTICE_VERSION = '1';

// Strict, so display_name, is_admin, created_via and any other key are rejected (SEC-080, SEC-084).
// The password policy (SEC-081) runs in the route so each reason is a field error.
export const signupSchema = z.strictObject({
  email,
  password: z.string(),
  role: z.enum(['buyer', 'seller']),
  acceptNotice: z.literal(true),
});

export const profileSchema = z.strictObject({
  companyName: text(200),
  gstin: z.string().trim().toUpperCase().regex(GSTIN_PATTERN, 'invalid_gstin'),
  contactName: text(100),
  contactPhone: z.string().trim().max(15).regex(/^\+?\d+$/, 'invalid_phone'),
});

// New account: T05 must also apply the SEC-002 policy. Existing account: password is verified (SEC-009).
export const acceptInviteSchema = z.strictObject({
  email,
  password: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
  profile: profileSchema,
  consent: z.literal(true, 'consent_required'), // explicit, unticked by default (SEC-088)
});

// T24: a signed-in seller claims an invite link (SEC-086b). Same profile and consent rule as accept.
export const claimInviteSchema = z.strictObject({
  profile: profileSchema,
  consent: z.literal(true, 'consent_required'),
});

export const auctionInputSchema = z
  .strictObject({
    product: text(200),
    qty: z.number().int().min(1).max(1_000_000_000),
    unit: text(30),
    deliveryTerms: text(1000),
    ceiling: moneySchema,
    reserve: moneySchema.nullable(),
    step: moneySchema,
    startAt: z.iso.datetime({ offset: true }), // "in the future" is checked against the DB clock
    durationMin: z.number().int().min(1).max(10_080),
  })
  .refine((a) => a.reserve === null || a.reserve <= a.ceiling, {
    path: ['reserve'],
    message: 'reserve_above_ceiling',
  });

/** PATCH body that moves only the start of a draft; the end follows from the stored duration. */
export const startTimeSchema = z.strictObject({ startAt: z.iso.datetime({ offset: true }) });

export const emptyBodySchema = z.strictObject({});
// T17: optional buyer-chosen label; `replaces` revokes that unused link in the same transaction.
export const INVITE_LABEL_MAX = 60;
export const inviteLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(INVITE_LABEL_MAX)
  .regex(/^[^\p{Cc}]+$/u, 'invalid_label');
export const createInviteSchema = z.strictObject({
  label: inviteLabelSchema.optional(),
  replaces: idSchema.optional(),
});
export const rejectSellerSchema = z.strictObject({ reason });
export const cancelSchema = z.strictObject({ reason });
export const overrideSchema = z.strictObject({ sellerId: idSchema, reason });
export const acceptRulesSchema = z.strictObject({ tcVersion: z.string().min(1).max(40) });

export const joinAuctionSchema = z.strictObject({ auctionId: idSchema });
export const placeBidSchema = z.strictObject({
  auctionId: idSchema,
  amount: moneySchema,
  requestId: z.uuidv4(),
  confirmedUnusual: z.boolean(),
});

export type SignupInput = z.input<typeof signupSchema>;
export type LoginInput = z.input<typeof loginSchema>;
export type ProfileInput = z.input<typeof profileSchema>;
export type AcceptInviteInput = z.input<typeof acceptInviteSchema>;
export type ClaimInviteInput = z.input<typeof claimInviteSchema>;
export type AuctionInput = z.input<typeof auctionInputSchema>;
export type AuctionData = z.output<typeof auctionInputSchema>;
export type CreateInviteInput = z.input<typeof createInviteSchema>;
export type RejectSellerInput = z.input<typeof rejectSellerSchema>;
export type CancelInput = z.input<typeof cancelSchema>;
export type OverrideInput = z.input<typeof overrideSchema>;
export type AcceptRulesInput = z.input<typeof acceptRulesSchema>;
export type JoinAuctionInput = z.input<typeof joinAuctionSchema>;
export type PlaceBidInput = z.input<typeof placeBidSchema>;
