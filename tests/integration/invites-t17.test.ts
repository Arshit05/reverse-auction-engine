// T17 acceptance against Postgres: invite labels, list with status, revoke, replace, correct counts.
// Needs TEST_DATABASE_URL (skipped without it); uses a throwaway schema.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { seedBuyer, setBuyerDisplayName } from '../../scripts/seed-buyer.ts';
import { hashInviteToken } from '../../src/server/api/routes/invites.ts';
import { createApp } from '../../src/server/app.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { createLogger } from '../../src/server/logger.ts';
import type { InviteListItem } from '../../src/shared/types.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';

describe.skipIf(!url)('invite list, labels and revoke (T17)', () => {
  const schema = `t17_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const sellerPassword = randomBytes(18).toString('base64url');
  const committed: string[] = [];
  const logLines: string[] = [];
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let buyerA: ReturnType<typeof request.agent>;
  let buyerB: ReturnType<typeof request.agent>;

  const post = (agent: ReturnType<typeof request.agent>, path: string, body: unknown = {}) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN).send(body as object);
  const login = async (email: string, pw: string) => {
    const agent = request.agent(app);
    expect((await post(agent, '/login', { email, password: pw })).status).toBe(200);
    return agent;
  };
  const createAuction = async () => {
    const res = await post(buyerA, '/auctions', {
      product: 'Steel rods', qty: 100, unit: 'kg', deliveryTerms: 'Delivered Pune', ceiling: '1000',
      reserve: null, step: '5', startAt: new Date(Date.now() + 24 * 3600_000).toISOString(), durationMin: 30,
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  const invite = async (auctionId: string, body: Record<string, unknown> = {}) => {
    const res = await post(buyerA, `/auctions/${auctionId}/invites`, body);
    expect(res.status).toBe(201);
    return { id: res.body.id as string, label: res.body.label as string | null, token: (res.body.url as string).split('/invite/')[1]! };
  };
  const accept = (token: string, email: string) =>
    post(request.agent(app), `/invites/${token}/accept`, { consent: true,
      email, password: sellerPassword,
      profile: { companyName: 'Acme Pvt Ltd', gstin: '27AAPFU0939F1ZV', contactName: 'Asha', contactPhone: '+919800000000' },
    });
  const list = async (auctionId: string) => {
    const res = await buyerA.get(`/api/auctions/${auctionId}/invites`);
    expect(res.status).toBe(200);
    return res.body.invites as InviteListItem[];
  };
  const card = async (auctionId: string) =>
    ((await buyerA.get('/api/auctions')).body.auctions as { id: string }[]).find((a) => a.id === auctionId);
  const audits = async (type: string, auctionId: string) =>
    (await pool.query<{ data: Record<string, unknown> }>(
      'SELECT data FROM audit_events WHERE type = $1 AND auction_id = $2 ORDER BY id', [type, auctionId],
    )).rows.map((r) => r.data);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    await seedBuyer(pool, 'buyer.a@example.com', password);
    await seedBuyer(pool, 'buyer.b@example.com', password);
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0,
      isProduction: false,
    };
    const ctx = createContext(config, pool, createLogger({ write: (line: string) => void logLines.push(line) }));
    ctx.subscribe((id) => void committed.push(id));
    app = createApp(ctx);
    buyerA = await login('buyer.a@example.com', password);
    buyerB = await login('buyer.b@example.com', password);
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('lists every link with label and status; never a link, token or hash', async () => {
    const id = await createAuction();
    const a = await invite(id, { label: '  Supplier A  ' });
    const b = await invite(id);
    const c = await invite(id, { label: 'Supplier C' });
    const d = await invite(id, { label: 'Supplier D' });
    expect(a.label).toBe('Supplier A');
    expect(b.label).toBeNull();
    expect((await accept(a.token, 'a@example.com')).status).toBe(200);
    expect((await post(buyerA, `/auctions/${id}/invites/${c.id}/revoke`)).status).toBe(204);
    await pool.query(`UPDATE invitations SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [d.id]);

    const items = await list(id);
    expect(items).toHaveLength(4);
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get(a.id)).toMatchObject({ label: 'Supplier A', status: 'registered', revokedAt: null });
    expect(byId.get(a.id)?.usedAt).toBeTruthy();
    expect(byId.get(b.id)).toMatchObject({ label: null, status: 'unused', usedAt: null });
    expect(byId.get(c.id)).toMatchObject({ label: 'Supplier C', status: 'revoked' });
    expect(byId.get(d.id)).toMatchObject({ status: 'expired' });
    expect(Object.keys(items[0]!).sort()).toEqual(['createdAt', 'expiresAt', 'id', 'label', 'revokedAt', 'status', 'usedAt']);
    const body = JSON.stringify(items);
    for (const t of [a, b, c, d]) {
      expect(body).not.toContain(t.token);
      expect(body).not.toContain(hashInviteToken(t.token));
    }
    expect(body).not.toContain('a@example.com');

    // Separate counts: revoked and expired links are not "invited" (UX-03).
    expect(await card(id)).toMatchObject({ invitedCount: 2, registeredCount: 1, unusedCount: 1 });
  });

  it('a revoked link is rejected with the same answer as an expired one (SEC-008)', async () => {
    const id = await createAuction();
    const revoked = await invite(id);
    const expired = await invite(id);
    committed.length = 0;
    expect((await post(buyerA, `/auctions/${id}/invites/${revoked.id}/revoke`)).status).toBe(204);
    expect(committed).toEqual([id]); // buyer live view republishes
    await pool.query(`UPDATE invitations SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [expired.id]);

    const answers = [];
    for (const t of [revoked, expired]) {
      answers.push(await request(app).get(`/api/invites/${t.token}`));
      answers.push(await accept(t.token, `late.${t.id}@example.com`));
    }
    for (const r of answers) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: 'invalid_invite' });
    }
    const users = await pool.query("SELECT 1 FROM users WHERE email LIKE 'late.%'");
    expect(users.rows).toHaveLength(0);
    expect(await audits('invite_revoked', id)).toEqual([{ invitationId: revoked.id, reason: 'revoked' }]);
  });

  it('only unused links can be revoked; used ones stay registered', async () => {
    const id = await createAuction();
    const used = await invite(id);
    expect((await accept(used.token, 'used@example.com')).status).toBe(200);
    const r = await post(buyerA, `/auctions/${id}/invites/${used.id}/revoke`);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'conflict' });
    const once = await invite(id);
    expect((await post(buyerA, `/auctions/${id}/invites/${once.id}/revoke`)).status).toBe(204);
    expect((await post(buyerA, `/auctions/${id}/invites/${once.id}/revoke`)).status).toBe(409);
    await expect(pool.query('UPDATE invitations SET revoked_at = now() WHERE id = $1', [used.id])).rejects.toThrow();
    expect((await list(id)).find((i) => i.id === used.id)?.status).toBe('registered');
  });

  it('replace revokes the old link, keeps its label and adds a new one (lost link)', async () => {
    const id = await createAuction();
    const old = await invite(id, { label: 'Supplier R' });
    const res = await post(buyerA, `/auctions/${id}/invites`, { replaces: old.id });
    expect(res.status).toBe(201);
    expect(res.body.label).toBe('Supplier R');
    const fresh = (res.body.url as string).split('/invite/')[1]!;
    expect((await request(app).get(`/api/invites/${old.token}`)).body).toEqual({ error: 'invalid_invite' });
    expect((await request(app).get(`/api/invites/${fresh}`)).status).toBe(200);
    const items = await list(id);
    expect(items.map((i) => [i.label, i.status]).sort()).toEqual([['Supplier R', 'revoked'], ['Supplier R', 'unused']]);
    expect(await audits('invite_revoked', id)).toEqual([{ invitationId: old.id, reason: 'replaced', replacedBy: res.body.id }]);
    expect(await audits('invite_created', id)).toHaveLength(2);

    // Replacing again (already revoked) is refused and creates nothing.
    const again = await post(buyerA, `/auctions/${id}/invites`, { replaces: old.id });
    expect(again.status).toBe(409);
    expect(await list(id)).toHaveLength(2);
    expect(await card(id)).toMatchObject({ invitedCount: 1, registeredCount: 0, unusedCount: 1 });
  });

  it('revoked links do not count towards publish (AR-14)', async () => {
    const id = await createAuction();
    const links = [await invite(id), await invite(id), await invite(id)];
    expect((await post(buyerA, `/auctions/${id}/invites/${links[0]!.id}/revoke`)).status).toBe(204);
    const r = await post(buyerA, `/auctions/${id}/publish`);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'conflict', fields: { invites: 'too_few_invites' } });
  });

  it('access control and input validation', async () => {
    const id = await createAuction();
    const other = await createAuction();
    const link = await invite(id);
    expect((await buyerB.get(`/api/auctions/${id}/invites`)).status).toBe(403);
    expect((await post(buyerB, `/auctions/${id}/invites/${link.id}/revoke`)).status).toBe(403);
    expect((await request(app).get(`/api/auctions/${id}/invites`)).status).toBe(401);
    // An invitation id from another auction is not found under this one.
    expect((await post(buyerA, `/auctions/${other}/invites/${link.id}/revoke`)).status).toBe(404);
    expect((await post(buyerA, `/auctions/${other}/invites`, { replaces: link.id })).status).toBe(404);
    expect((await post(buyerA, `/auctions/${id}/invites/${randomUUID()}/revoke`)).status).toBe(404);
    expect((await post(buyerA, `/auctions/${id}/invites/not-a-uuid/revoke`)).status).toBe(404);
    expect((await post(buyerA, `/auctions/${id}/invites/${link.id}/revoke`, { x: 1 })).status).toBe(400);
    const long = await post(buyerA, `/auctions/${id}/invites`, { label: 'x'.repeat(61) });
    expect(long.status).toBe(400);
    const ctl = await post(buyerA, `/auctions/${id}/invites`, { label: 'a\u0007b' });
    expect(ctl.body).toEqual({ error: 'invalid_input', fields: { label: 'invalid_label' } });
    expect((await post(buyerA, `/auctions/${id}/invites`, { extra: true })).status).toBe(400);
    expect((await list(id)).map((i) => i.status)).toEqual(['unused']);

    // A seller cannot see the list (role check).
    const seller = request.agent(app);
    expect((await post(seller, `/invites/${link.token}/accept`, { consent: true,
      email: 'acl.seller@example.com', password: sellerPassword,
      profile: { companyName: 'Acme Pvt Ltd', gstin: '27AAPFU0939F1ZV', contactName: 'Asha', contactPhone: '+919800000000' },
    })).status).toBe(200);
    expect((await seller.get(`/api/auctions/${id}/invites`)).status).toBe(403);
    expect(logLines.join('')).not.toContain(link.token);
  });
  it('CR-3: invite page buyerName is the display name or "A buyer", never an email', async () => {
    const id = await createAuction();
    const first = await invite(id);
    const nameless = await request(app).get(`/api/invites/${first.token}`);
    expect(nameless.body.buyerName).toBe('A buyer');
    expect(JSON.stringify(nameless.body)).not.toContain('@');

    await setBuyerDisplayName(pool, 'buyer.a@example.com', '  Acme Metals Pvt Ltd ');
    const named = await request(app).get(`/api/invites/${first.token}`);
    expect(Object.keys(named.body).sort()).toEqual(['buyerName', 'buyerSelfRegistered', 'expiresAt', 'product', 'qty', 'startAt', 'unit']);
    expect(named.body.buyerName).toBe('Acme Metals Pvt Ltd');
    expect(named.body.buyerSelfRegistered).toBe(false);
    await pool.query("UPDATE users SET created_via = 'signup' WHERE email = 'buyer.a@example.com'");
    expect((await request(app).get(`/api/invites/${first.token}`)).body.buyerSelfRegistered).toBe(true);
    expect(JSON.stringify(named.body)).not.toContain('@');
    expect(JSON.stringify(named.body)).not.toContain('buyer.a');
    expect(logLines.join('')).not.toContain('Acme Metals');

    // Revoked and unknown tokens: identical generic answer, no name.
    const second = await invite(id);
    await post(buyerA, `/auctions/${id}/invites/${second.id}/revoke`);
    const dead = await request(app).get(`/api/invites/${second.token}`);
    const unknown = await request(app).get(`/api/invites/${'A'.repeat(43)}`);
    expect(dead.body).toEqual({ error: 'invalid_invite' });
    expect(dead.status).toBe(unknown.status);
    expect(unknown.body).toEqual({ error: 'invalid_invite' });

    await expect(setBuyerDisplayName(pool, 'buyer.a@example.com', 'x'.repeat(81))).rejects.toThrow();
    await expect(pool.query(`UPDATE users SET display_name = '' WHERE email = 'buyer.a@example.com'`)).rejects.toThrow();
    await expect(setBuyerDisplayName(pool, 'nobody@example.com', 'Name')).rejects.toThrow('No buyer account');
  });
});
