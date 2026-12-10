// Local test cycle: a fresh buyer, one Draft auction and four suppliers who have already joined it
// (Pending approval), plus one spare invite link for testing the invite flow by hand.
// With --listed: a Draft Listed auction instead, with no invitations or invite link, so that join requests
// and approvals are done on screen. The start must be more than 15 minutes ahead (default 25).
// Usage: npm run demo:cycle [-- --listed] [--start-in 60] [--duration 30] [--buyer-email cycle-buyer@example.com] [--reset-passwords]
// --start-in: minutes until the auction starts (default 60, or 25 with --listed; publish before then). --duration: minutes it
// lasts (default 30, 10 to 240; the app itself allows 1 to 10080).
// Runs as the app role (DATABASE_URL), through the same hashing, audit and terms code as the app.
// Passwords are printed once and stored nowhere. Refuses NODE_ENV=production and non-local databases.
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import type pg from 'pg';
import { hashInviteToken, INVITE_TTL_HOURS, newInviteToken } from '../src/server/api/routes/invites.ts';
import { upsertProfile } from '../src/server/queries.ts';
import { writeAudit } from '../src/server/audit.ts';
import { hashPassword } from '../src/server/auth/password.ts';
import { withTransaction } from '../src/server/db.ts';
import { CURRENT_TC_VERSION } from '../src/server/terms.ts';
import { assertDemoEnvironment } from './demo-seed.ts';
import { assertPassword, normaliseEmail, runScript } from './lib.ts';
import { resetPassword } from './reset-password.ts';
import { seedBuyer } from './seed-buyer.ts';

export { assertDemoEnvironment };
export const CYCLE_BUYER_NAME = 'Cycle Test Metals Pvt Ltd';
export const SPARE_LABEL = 'Spare supplier';

const SELLERS = [
  { company: 'Alpha Wires Pvt Ltd', gstin: '27AAAPA1234A1Z5', contact: 'Asha Rao', phone: '9876500001' },
  { company: 'Bharat Cables Pvt Ltd', gstin: '29BBBPB2345B1Z6', contact: 'Bhavin Shah', phone: '9876500002' },
  { company: 'Chandra Conductors Pvt Ltd', gstin: '24CCCPC3456C1Z7', contact: 'Chitra Nair', phone: '9876500003' },
  { company: 'Delta Copper Works Pvt Ltd', gstin: '33DDDPD4567D1Z8', contact: 'Dev Malhotra', phone: '9876500004' },
] as const;

export interface CycleAccount { email: string; password: string | null; company?: string }
export interface CycleResult {
  buyer: CycleAccount;
  sellers: CycleAccount[];
  auctionId: string;
  startAt: Date;
  durationMin: number;
  /** Null for a Listed auction: nobody is invited. */
  spareLink: string | null;
}

export interface CycleOptions {
  appOrigin: string;
  buyerEmail?: string;
  startInMinutes?: number;
  durationMin?: number;
  resetPasswords?: boolean;
  listed?: boolean;
}

const newPassword = (): string => randomBytes(18).toString('base64url');

/** Business names are unique among buyers (FR-72): a new buyer gets the fixed name, numbered if taken. */
async function freeBuyerName(pool: pg.Pool): Promise<string> {
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? CYCLE_BUYER_NAME : `${CYCLE_BUYER_NAME} ${n}`;
    const taken = await pool.query(
      `SELECT 1 FROM users WHERE role = 'buyer'
         AND lower(regexp_replace(btrim(display_name), '\\s+', ' ', 'g')) = lower($1)`,
      [name],
    );
    if (taken.rows.length === 0) return name;
  }
}

/** Creates the account, or reuses it. A reused account keeps its password unless resetPasswords is set. */
async function ensureAccount(
  pool: pg.Pool, email: string, role: 'buyer' | 'seller', reset: boolean,
): Promise<{ id: string; password: string | null }> {
  const found = await pool.query<{ id: string; role: string }>('SELECT id, role FROM users WHERE email = $1', [email]);
  const existing = found.rows[0];
  if (existing) {
    if (existing.role !== role) throw new Error(`The account ${email} exists with a different role.`);
    if (!reset) return { id: existing.id, password: null };
    const password = newPassword();
    await resetPassword(pool, email, password);
    return { id: existing.id, password };
  }
  const password = newPassword();
  if (role === 'buyer') return { id: await seedBuyer(pool, email, password, await freeBuyerName(pool)), password };
  assertPassword(password, email);
  const hash = await hashPassword(password);
  const id = await withTransaction(pool, async (client) => {
    const r = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role, created_via) VALUES ($1, $2, 'seller', 'invite')
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [email, hash],
    );
    const sid = r.rows[0]?.id;
    if (!sid) throw new Error(`The account ${email} already exists.`);
    await writeAudit(client, { type: 'account_created', data: { userId: sid, via: 'demo-cycle' } });
    return sid;
  });
  return { id, password };
}

export async function seedCycle(pool: pg.Pool, options: CycleOptions): Promise<CycleResult> {
  const buyerEmail = normaliseEmail(options.buyerEmail ?? 'cycle-buyer@example.com');
  const listed = options.listed === true;
  const startIn = options.startInMinutes ?? (listed ? 25 : 60);
  const duration = options.durationMin ?? 30;
  if (!Number.isInteger(duration) || duration < 10 || duration > 240) {
    throw new Error('--duration must be a whole number of minutes from 10 to 240.');
  }
  // A Listed auction can only be published more than 15 minutes ahead.
  const minStartIn = listed ? 16 : 5;
  if (!Number.isInteger(startIn) || startIn < minStartIn || startIn > 1440) {
    throw new Error(`--start-in must be a whole number of minutes from ${minStartIn} to 1440.`);
  }
  const reset = options.resetPasswords === true;
  const buyer = await ensureAccount(pool, buyerEmail, 'buyer', reset);
  const named = await pool.query<{ display_name: string | null }>('SELECT display_name FROM users WHERE id = $1', [buyer.id]);
  const sellerAccounts: { id: string; password: string | null; email: string; s: (typeof SELLERS)[number] }[] = [];
  for (const [i, s] of SELLERS.entries()) {
    const email = `cycle-seller${i + 1}@example.com`;
    sellerAccounts.push({ ...(await ensureAccount(pool, email, 'seller', reset)), email, s });
  }
  const startAt = new Date(Date.now() + startIn * 60_000);
  const spareToken = newInviteToken();

  const auctionId = await withTransaction(pool, async (client) => {
    // Money is paise: ceiling 90.00, reserve 60.00 (internal), step 0.50.
    const a = await client.query<{ id: string }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, reserve_paise,
         step_paise, start_at, duration_min, end_at, tc_version, visibility)
       VALUES ($1, 'Copper wire 2.5mm', 1000, 'm', 'Delivered to the buyer works, within 7 days of award.',
         9000, 6000, 50, $2, $4::int, $2::timestamptz + make_interval(mins => $4::int), $3, $5)
       RETURNING id`,
      [buyer.id, startAt.toISOString(), CURRENT_TC_VERSION, duration, listed ? 'listed' : 'private'],
    );
    const id = a.rows[0]!.id;
    if (listed) return id;
    for (const acc of sellerAccounts) {
      const token = newInviteToken();
      const inv = await client.query<{ id: string }>(
        `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at, label)
         VALUES ($1, $2, $3, clock_timestamp() + make_interval(hours => $4::int), clock_timestamp(), $5)
         RETURNING id`,
        [id, acc.id, hashInviteToken(token), INVITE_TTL_HOURS, acc.s.company],
      );
      const invitationId = inv.rows[0]!.id;
      const event = await upsertProfile(client, acc.id, buyer.id, {
        companyName: acc.s.company, gstin: acc.s.gstin, contactName: acc.s.contact, contactPhone: acc.s.phone,
      });
      const actor = { auctionId: id, actorUserId: acc.id };
      if (event !== 'locked' && event !== 'missing') {
        await writeAudit(client, { ...actor, type: event, data: { buyerId: buyer.id } });
      }
      await writeAudit(client, {
        ...actor, type: 'invite_accepted', data: { invitationId, newAccount: acc.password !== null, via: 'demo-cycle' },
      });
    }
    const spare = await client.query<{ id: string }>(
      `INSERT INTO invitations (auction_id, token_hash, expires_at, label)
       VALUES ($1, $2, clock_timestamp() + make_interval(hours => $3::int), $4) RETURNING id`,
      [id, hashInviteToken(spareToken), INVITE_TTL_HOURS, SPARE_LABEL],
    );
    await writeAudit(client, {
      type: 'invite_created', auctionId: id, actorUserId: buyer.id, data: { invitationId: spare.rows[0]!.id },
    });
    return id;
  });
  return {
    buyer: { email: buyerEmail, password: buyer.password, company: named.rows[0]?.display_name ?? '' },
    sellers: sellerAccounts.map((a) => ({ email: a.email, password: a.password, company: a.s.company })),
    auctionId, startAt, durationMin: duration,
    spareLink: listed ? null : `${options.appOrigin}/invite/${spareToken}`,
  };
}

if (import.meta.main) {
  await runScript(async (pool) => {
    assertDemoEnvironment(process.env);
    const { values } = parseArgs({
      options: {
        'start-in': { type: 'string' }, duration: { type: 'string' }, 'buyer-email': { type: 'string' }, 'reset-passwords': { type: 'boolean' },
        listed: { type: 'boolean' },
      },
    });
    const appOrigin = process.env.APP_ORIGIN;
    if (!appOrigin) throw new Error('Missing environment variable: APP_ORIGIN');
    const r = await seedCycle(pool, {
      appOrigin, buyerEmail: values['buyer-email'], resetPasswords: values['reset-passwords'], listed: values.listed,
      startInMinutes: values['start-in'] === undefined ? undefined : Number(values['start-in']),
      durationMin: values.duration === undefined ? undefined : Number(values.duration),
    });
    const pw = (a: CycleAccount) => a.password ?? '(existing account: password unchanged)';
    console.log('Test cycle created. Passwords are shown once and not saved anywhere.\n');
    console.log('ROLE      EMAIL                          PASSWORD                  NAME');
    console.log(`Buyer     ${r.buyer.email.padEnd(30)} ${pw(r.buyer).padEnd(25)} ${r.buyer.company}`);
    for (const [i, s] of r.sellers.entries()) {
      console.log(`Seller ${i + 1}  ${s.email.padEnd(30)} ${pw(s).padEnd(25)} ${s.company}`);
    }
    console.log(`\nBuyer login page: ${appOrigin}/login`);
    if (r.spareLink) {
      console.log(`Spare invite link (${SPARE_LABEL}, single use, valid ${INVITE_TTL_HOURS} hours):\n  ${r.spareLink}`);
    }
    const ist = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    console.log(`\nDraft ${r.spareLink ? '' : 'LISTED '}auction "Copper wire 2.5mm": ceiling Rs 90.00, reserve Rs 60.00, step Rs 0.50, ${r.durationMin} minutes.`);
    if (r.spareLink) {
      console.log(`Starts ${ist(r.startAt)} IST. Publish it before then.`);
    } else {
      const cutoff = ist(new Date(r.startAt.getTime() - 15 * 60_000));
      console.log(`Starts ${ist(r.startAt)} IST. Nobody is invited: sellers ask to join on screen.`);
      console.log(`Publish and send the requests before ${cutoff} IST (15 minutes before the start).`);
    }
  });
}
