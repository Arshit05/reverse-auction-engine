import express, { type Request } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { originCheck } from '../../src/server/auth/index.ts';
import { checkAuctionAccess, requireRole } from '../../src/server/auth/guards.ts';
import { apiRateLimit, loginEmailKey } from '../../src/server/auth/limits.ts';
import { ABSOLUTE_TIMEOUT_MS, currentUser, enforceAbsoluteTimeout } from '../../src/server/auth/session.ts';

const ORIGIN = 'http://localhost:5173';
const AUCTION = '6f1c1a3e-6a7b-4c0e-9f5e-2b8f3f0a1d11';

function appWith(...handlers: express.RequestHandler[]) {
  const app = express();
  app.use(express.json(), ...handlers);
  app.all('/{*any}', (_req, res) => void res.json({ ok: true }));
  return app;
}

describe('originCheck (SEC-015)', () => {
  const app = appWith(originCheck(ORIGIN));
  it('allows same-origin JSON writes and any GET', async () => {
    expect((await request(app).post('/x').set('Origin', ORIGIN).send({})).status).toBe(200);
    expect((await request(app).get('/x').set('Origin', 'https://evil.example')).status).toBe(200);
  });
  it('rejects cross-origin, missing Origin and non-JSON writes', async () => {
    const evil = await request(app).post('/x').set('Origin', 'https://evil.example').send({});
    expect(evil.status).toBe(403);
    expect(evil.body).toEqual({ error: 'forbidden' });
    expect((await request(app).post('/x').send({})).status).toBe(403);
    const form = await request(app).post('/x').set('Origin', ORIGIN).type('form').send('a=1');
    expect(form.status).toBe(403);
    expect((await request(app).delete('/x').set('Origin', ORIGIN)).status).toBe(403);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('loginEmailKey', () => {
  it('normalises like the login schema and ignores junk', () => {
    expect(loginEmailKey({ email: '  A@B.com ' })).toBe('a@b.com');
    expect(loginEmailKey({ email: 5 })).toBeNull();
    expect(loginEmailKey({ email: '   ' })).toBeNull();
    expect(loginEmailKey({ email: 'x'.repeat(255) })).toBeNull();
    expect(loginEmailKey(undefined)).toBeNull();
  });
});

function fakeSession(data: Record<string, unknown>) {
  const s = { ...data, destroyed: false, destroy(cb: (e?: unknown) => void) { this.destroyed = true; cb(); } };
  return s;
}

describe('enforceAbsoluteTimeout (SEC-005)', () => {
  const run = (session: ReturnType<typeof fakeSession>, now: number) =>
    new Promise<unknown>((resolve) =>
      enforceAbsoluteTimeout(() => now)({ session } as unknown as Request, {} as never, resolve));

  it('keeps sessions younger than 12 h and destroys older ones', async () => {
    const young = fakeSession({ userId: 'u', role: 'buyer', authAt: 1000 });
    await run(young, 1000 + ABSOLUTE_TIMEOUT_MS);
    expect(young.destroyed).toBe(false);
    const old = fakeSession({ userId: 'u', role: 'buyer', authAt: 1000 });
    await run(old, 1001 + ABSOLUTE_TIMEOUT_MS);
    expect(old.destroyed).toBe(true);
  });
  it('destroys a signed-in session with no login time', async () => {
    const s = fakeSession({ userId: 'u', role: 'buyer' });
    await run(s, 0);
    expect(s.destroyed).toBe(true);
  });
  it('currentUser is null without a session', () => {
    expect(currentUser({} as Request)).toBeNull();
    expect(currentUser({ session: { userId: 'u', role: 'seller' } } as unknown as Request))
      .toEqual({ id: 'u', role: 'seller' });
  });
});

describe('requireRole and API rate limit', () => {
  const as = (role?: string) => (req: Request, _res: unknown, next: () => void) => {
    (req as unknown as { session: unknown }).session = role ? { userId: 'u1', role } : {};
    next();
  };
  it('gives 401 without a session and 403 for the wrong role', async () => {
    expect((await request(appWith(as(), requireRole('buyer'))).get('/x')).status).toBe(401);
    expect((await request(appWith(as('seller'), requireRole('buyer'))).get('/x')).status).toBe(403);
    expect((await request(appWith(as('buyer'), requireRole('buyer'))).get('/x')).status).toBe(200);
  });
  it('limits unauthenticated clients to 60 requests per minute per IP', async () => {
    const app = appWith(as(), apiRateLimit());
    for (let i = 0; i < 60; i++) expect((await request(app).get('/x')).status).toBe(200);
    const res = await request(app).get('/x');
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'rate_limited' });
  });
  it('limits signed-in users to 120 per minute', async () => {
    const app = appWith(as('buyer'), apiRateLimit());
    for (let i = 0; i < 120; i++) expect((await request(app).get('/x')).status).toBe(200);
    expect((await request(app).get('/x')).status).toBe(429);
  });
});

describe('checkAuctionAccess (SEC-010)', () => {
  const db = (rows: unknown[]) => ({ query: async () => ({ rows }) }) as never;
  it('buyer: owner, forbidden for another buyer, not_found when missing', async () => {
    const user = { id: 'b1', role: 'buyer' as const };
    expect(await checkAuctionAccess(db([{ buyer_id: 'b1' }]), AUCTION, user)).toBe('owner');
    expect(await checkAuctionAccess(db([{ buyer_id: 'b2' }]), AUCTION, user)).toBe('forbidden');
    expect(await checkAuctionAccess(db([]), AUCTION, user)).toBe('not_found');
  });
  it('seller: invited only with an accepted invitation, otherwise not_found', async () => {
    const user = { id: 's1', role: 'seller' as const };
    expect(await checkAuctionAccess(db([{}]), AUCTION, user)).toBe('invited');
    expect(await checkAuctionAccess(db([]), AUCTION, user)).toBe('not_found');
  });
  it('rejects non-UUID ids without querying', async () => {
    const throwing = { query: async () => { throw new Error('should not query'); } } as never;
    expect(await checkAuctionAccess(throwing, "1' OR 1=1", { id: 'b1', role: 'buyer' })).toBe('not_found');
  });
});
