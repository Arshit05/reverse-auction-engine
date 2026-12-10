// Local demo data: one buyer, one draft auction with the PRD example, three supplier invite links.
// Usage: npm run demo:seed [-- --email demo-buyer@example.com] [--start-in 60]
// Runs as the app role (DATABASE_URL), through the same hashing and audit code as the app.
// The generated buyer password is printed once and stored nowhere. Refuses NODE_ENV=production
// and any database that is not on this computer.
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import type pg from 'pg';
import { hashInviteToken, INVITE_TTL_HOURS, newInviteToken } from '../src/server/api/routes/invites.ts';
import { writeAudit } from '../src/server/audit.ts';
import { withTransaction } from '../src/server/db.ts';
import { CURRENT_TC_VERSION } from '../src/server/terms.ts';
import { seedBuyer } from './seed-buyer.ts';
import { normaliseEmail, runScript } from './lib.ts';

export const DEMO_BUYER_NAME = 'Demo Metals Pvt Ltd';
export const DEMO_LABELS = ['Demo supplier A', 'Demo supplier B', 'Demo supplier C'] as const;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Throws unless this looks like a local development database. */
export function assertDemoEnvironment(env: Record<string, string | undefined>): void {
  if (env.NODE_ENV === 'production') throw new Error('Refusing to seed demo data when NODE_ENV is production.');
  const url = env.DATABASE_URL;
  if (!url || !URL.canParse(url)) throw new Error('Missing or invalid environment variable: DATABASE_URL');
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) {
    throw new Error('Refusing to seed demo data: DATABASE_URL is not a local database.');
  }
}

export interface DemoResult {
  buyerEmail: string;
  buyerPassword: string;
  auctionId: string;
  startAt: Date;
  links: { label: string; url: string }[];
}

export async function seedDemo(
  pool: pg.Pool,
  options: { appOrigin: string; email?: string; startInMinutes?: number },
): Promise<DemoResult> {
  const buyerEmail = normaliseEmail(options.email ?? 'demo-buyer@example.com');
  const startInMinutes = options.startInMinutes ?? 60;
  if (!Number.isInteger(startInMinutes) || startInMinutes < 5 || startInMinutes > 1440) {
    throw new Error('--start-in must be a whole number of minutes from 5 to 1440.');
  }
  const buyerPassword = randomBytes(18).toString('base64url');
  const buyerId = await seedBuyer(pool, buyerEmail, buyerPassword, DEMO_BUYER_NAME);
  const startAt = new Date(Date.now() + startInMinutes * 60_000);
  const tokens = DEMO_LABELS.map(() => newInviteToken());
  const auctionId = await withTransaction(pool, async (client) => {
    // PRD example: steel rods 12 mm, 500 kg, ceiling Rs 70.00/kg, step Rs 0.50, 10 minutes. Money is paise.
    const a = await client.query<{ id: string }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, reserve_paise,
         step_paise, start_at, duration_min, end_at, tc_version)
       VALUES ($1, 'Steel rods 12mm', 500, 'kg', 'Delivered to the buyer works, within 7 days of award.',
         7000, NULL, 50, $2, 10, $2::timestamptz + make_interval(mins => 10), $3)
       RETURNING id`,
      [buyerId, startAt.toISOString(), CURRENT_TC_VERSION],
    );
    const id = a.rows[0]!.id;
    for (const [i, token] of tokens.entries()) {
      const inv = await client.query<{ id: string }>(
        `INSERT INTO invitations (auction_id, token_hash, expires_at, label)
         VALUES ($1, $2, clock_timestamp() + make_interval(hours => $3::int), $4) RETURNING id`,
        [id, hashInviteToken(token), INVITE_TTL_HOURS, DEMO_LABELS[i]],
      );
      await writeAudit(client, {
        type: 'invite_created', auctionId: id, actorUserId: buyerId, data: { invitationId: inv.rows[0]!.id },
      });
    }
    return id;
  });
  return {
    buyerEmail, buyerPassword, auctionId, startAt,
    links: tokens.map((t, i) => ({ label: DEMO_LABELS[i]!, url: `${options.appOrigin}/invite/${t}` })),
  };
}

if (import.meta.main) {
  await runScript(async (pool) => {
    assertDemoEnvironment(process.env);
    const { values } = parseArgs({ options: { email: { type: 'string' }, 'start-in': { type: 'string' } } });
    const appOrigin = process.env.APP_ORIGIN;
    if (!appOrigin) throw new Error('Missing environment variable: APP_ORIGIN');
    const r = await seedDemo(pool, {
      appOrigin,
      email: values.email,
      startInMinutes: values['start-in'] === undefined ? undefined : Number(values['start-in']),
    });
    console.log('Demo data created.\n');
    console.log(`Buyer login:    ${r.buyerEmail}`);
    console.log(`Buyer password: ${r.buyerPassword}   (shown once, not saved anywhere)\n`);
    console.log(`Draft auction "Steel rods 12mm" starts ${r.startAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST.`);
    console.log('Publish it before that time. Invite links (single use, valid 72 hours):');
    for (const l of r.links) console.log(`  ${l.label}: ${l.url}`);
  });
}
