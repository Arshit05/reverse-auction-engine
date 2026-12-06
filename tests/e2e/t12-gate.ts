/// <reference lib="dom" />
// T12 check: result pages and invite page in headless Edge against the real server, full flow to an override.
// Run: npm run build, then  node --env-file=.env tests/e2e/t12-gate.ts <screenshot-dir>   (Node 24, PostgreSQL up).
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chromium, type Page } from '@playwright/test';
import pg from 'pg';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { seedBuyer } from '../../scripts/seed-buyer.ts';

const ORIGIN = `http://localhost:${process.env.E2E_WEB_PORT ?? 5173}`;
const PASSWORD = `t12-${randomBytes(12).toString('base64url')}`;
const SHOTS = process.argv[2] ?? '.';
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const record = (id: string, pass: boolean, detail: unknown = '') => {
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
};
const children: ChildProcess[] = [];

class Api {
  cookie = '';
  async call(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { Origin: ORIGIN };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${ORIGIN}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.getSetCookie()[0];
    if (sc) this.cookie = sc.split(';')[0]!;
    const raw = await res.text();
    let parsed: Json | null = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed, raw };
  }
}

async function start() {
  const env = { ...process.env, NODE_ENV: 'development', APP_ORIGIN: ORIGIN, PORT: process.env.E2E_API_PORT ?? '3000' } as Record<string, string | undefined>;
  delete env.TEST_DATABASE_URL;
  children.push(spawn(process.execPath, ['dist/server/index.js'], { env, stdio: 'ignore' }));
  children.push(spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'tests/e2e/vite.e2e.config.ts'], { stdio: 'ignore' }));
  for (let i = 0; i < 200; i += 1) {
    try { if ((await fetch(`http://localhost:${process.env.E2E_API_PORT ?? 3000}/healthz`)).status === 200 && (await fetch(`${ORIGIN}/login`)).status === 200) return; } catch { /* */ }
    await sleep(100);
  }
  throw new Error('server did not start');
}

async function login(page: Page, email: string) {
  await page.goto(`${ORIGIN}/login`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.waitForURL(/\/(buyer|seller)$/, { timeout: 10_000 });
}
const hasText = (page: Page, t: string) => page.waitForFunction((x) => document.body.innerText.includes(x), t, { timeout: 10_000 }).then(() => true, () => false);

async function main() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  try {
    await start();
    const buyerEmail = `t12.buyer.${randomBytes(3).toString('hex')}@example.com`;
    await seedBuyer(pool, buyerEmail, PASSWORD);
    const buyer = new Api();
    await buyer.call('POST', '/login', { email: buyerEmail, password: PASSWORD });
    const now = new Date(String((await pool.query('SELECT clock_timestamp() AS t')).rows[0].t));
    const mk = async (product: string) => {
      const r = await buyer.call('POST', '/auctions', {
        product, qty: 100, unit: 'kg', deliveryTerms: 'Delivered to plant', ceiling: '1000.00', reserve: '900.00',
        step: '1.00', startAt: new Date(now.getTime() + 70_000).toISOString(), durationMin: 1,
      });
      return String(r.body!.id);
    };
    const A = await mk('T12 Steel Rods');
    const N = await mk('T12 No Bid Auction');
    const sellers: { email: string; api: Api; id: string; company: string }[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const api = new Api();
      const email = `t12.s${i}.${randomBytes(3).toString('hex')}@example.com`;
      const company = `T12 Supplier ${i}`;
      const invs: string[] = [];
      for (const id of [A, N]) invs.push(String((await buyer.call('POST', `/auctions/${id}/invites`, {})).body!.url).split('/invite/')[1]!);
      const r = await api.call('POST', `/invites/${invs[0]}/accept`, { consent: true, email, password: PASSWORD, profile: { companyName: company, gstin: `27ABCDE${1000 + i}F1Z5`.slice(0, 15), contactName: `C${i}`, contactPhone: `+91987650000${i}` } });
      if (r.status !== 200) throw new Error(`accept ${r.status} ${r.raw}`);
      const p = (await api.call('GET', '/me')).body!;
      await api.call('POST', `/invites/${invs[1]}/accept`, { consent: true, email, password: PASSWORD, profile: { companyName: company, gstin: `27ABCDE${1000 + i}F1Z5`.slice(0, 15), contactName: `C${i}`, contactPhone: `+91987650000${i}` } });
      sellers.push({ email, api, id: String(p.id), company });
    }
    await pool.query(`UPDATE seller_profiles SET status = 'approved' WHERE seller_id = ANY($1::uuid[])`, [sellers.map((s) => s.id)]);
    for (const id of [A, N]) record(`publish ${id.slice(0, 4)}`, (await buyer.call('POST', `/auctions/${id}/publish`, {})).status === 204);
    for (const s of sellers) for (const id of [A, N]) await s.api.call('POST', `/auctions/${id}/accept-rules`, { tcVersion: 'v0-placeholder' });

    // Invite page (real server) with a fresh link.
    const invTok = String((await buyer.call('POST', `/auctions/${N}/invites`, {})).body!.url).split('/invite/')[1]!;
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    const ip = await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage();
    await ip.goto(`${ORIGIN}/invite/${invTok}`);
    record('invite page shows qty and unit', await hasText(ip, '100 kg'));
    const itx = await ip.innerText('body');
    record('invite page has no ceiling or reserve', !itx.match(/1,?000.|b900b|reserve price/i), itx.slice(0, 300));
    await ip.screenshot({ path: `${SHOTS}/invite-mobile.png`, fullPage: true });
    const raw = await (await fetch(`${ORIGIN}/api/invites/${invTok}`)).json() as Json;
    record('invite api keys', JSON.stringify(Object.keys(raw).sort()) === JSON.stringify(['buyerName', 'buyerSelfRegistered', 'expiresAt', 'product', 'qty', 'startAt', 'unit']), Object.keys(raw));

    // Bids once live.
    while (Date.now() < now.getTime() + 72_000) await sleep(500);
    const socks: Socket[] = [];
    const prices = ['600.00', '560.00', '700.00']; // seller 2 lowest
    for (const [i, s] of sellers.entries()) {
      const sock = connectSocket(ORIGIN, { transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: { Origin: ORIGIN, Cookie: s.api.cookie } });
      socks.push(sock);
      await new Promise<void>((res, rej) => { sock.once('connect', () => res()); sock.once('connect_error', rej); });
      await sock.timeout(8000).emitWithAck('join_auction', { auctionId: A });
      const out = await sock.timeout(8000).emitWithAck('place_bid', { auctionId: A, amount: prices[i], requestId: randomUUID(), confirmedUnusual: false }) as Json;
      record(`bid s${i + 1}`, out.accepted === true, out);
    }
    const early = await buyer.call('GET', `/auctions/${A}/result`);
    record('no_result_yet 409', early.status === 409 && early.body?.fields?.form === 'no_result_yet', early.raw);
    for (const s of socks) s.close();
    const st = async () => (await pool.query(`SELECT state FROM auctions WHERE id = $1`, [A])).rows[0].state as string;
    for (let i = 0; i < 300 && (await st()) !== 'awarded'; i += 1) await sleep(1000);
    record('auction awarded', (await st()) === 'awarded');
    await sleep(1500);


    // Seller views.
    const sellerShot = async (i: number, id: string, file: string, expect: string) => {
      const p = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
      await login(p, sellers[i]!.email);
      await p.goto(`${ORIGIN}/seller/auctions/${id}/result`);
      const ok = await hasText(p, expect);
      await p.screenshot({ path: `${SHOTS}/${file}.png`, fullPage: true });
      const txt = await p.innerText('body');
      return { ok, txt, p };
    };
    const s2 = await sellerShot(1, A, 'seller-won', 'You won this auction.');
    record('seller won', s2.ok && /final rank: 1/.test(s2.txt) && !/Supplier 1|Supplier 3|600|700|900/.test(s2.txt), s2.txt.slice(0, 400));
    const sN = await sellerShot(0, N, 'seller-no-winner', 'Closed, no winner.');
    record('seller no winner', sN.ok && !/Reserve|No Bids/i.test(sN.txt), sN.txt.slice(0, 300));
    // Live room after end shows own final bid (UX-07b).
    await s2.p.goto(`${ORIGIN}/seller/auctions/${A}/live`);
    record('live room shows final bid', await hasText(s2.p, 'Your best bid: ₹560.00'));
    await s2.p.screenshot({ path: `${SHOTS}/seller-live-after-close.png`, fullPage: true });

    // Buyer result and override through the UI.
    const bp = await (await browser.newContext({ viewport: { width: 900, height: 900 } })).newPage();
    await login(bp, buyerEmail);
    await bp.goto(`${ORIGIN}/buyer/auctions/${A}/result`);
    record('buyer result loads', await hasText(bp, 'Change the award'));
    record('csv link', (await bp.getByRole('link', { name: /Download bid and award history/ }).getAttribute('href')) === `/api/auctions/${A}/export.csv`);
    const csv = await buyer.call('GET', `/auctions/${A}/export.csv`);
    record('csv 200', csv.status === 200 && csv.raw.length > 50);
    await bp.screenshot({ path: `${SHOTS}/buyer-before.png`, fullPage: true });
    const opts = await bp.locator('#override-seller option').allInnerTexts();
    record('candidates listed', opts.length === 3, opts);
    await bp.selectOption('#override-seller', { index: 1 });
    await bp.fill('#override-reason', 'short');
    await bp.getByRole('button', { name: 'Review the change' }).click();
    record('short reason error', await hasText(bp, 'at least 10 characters'));
    await bp.fill('#override-reason', 'Preferred supplier has better quality record');
    await bp.getByRole('button', { name: 'Review the change' }).click();
    record('confirmation shows both and difference', await hasText(bp, 'Price difference'));
    await bp.screenshot({ path: `${SHOTS}/buyer-confirm.png`, fullPage: true });
    await bp.getByRole('button', { name: /^Yes, change the award/ }).click();
    record('override done, original shown', await hasText(bp, 'Original automatic award'));
    const bt = await bp.innerText('body');
    record('after override text', /T12 Supplier 1/.test(bt) && /T12 Supplier 2/.test(bt) && /changed by you/.test(bt) && /no further change/.test(bt), bt.slice(0, 600));
    await bp.screenshot({ path: `${SHOTS}/buyer-after.png`, fullPage: true });
    const again = await buyer.call('POST', `/auctions/${A}/override`, { sellerId: sellers[2]!.id, reason: 'Second try should fail' });
    record('second override 409', again.status === 409 && again.body?.fields?.form === 'already_overridden', again.raw);

    // Seller views after override.
    const s2b = await sellerShot(1, A, 'seller-original-winner-after', 'Not won: the buyer changed the award.');
    record('original winner sees change', s2b.ok, s2b.txt.slice(0, 300));
    const s1b = await sellerShot(0, A, 'seller-chosen-after', 'You won this auction.');
    record('chosen seller won', s1b.ok && /chose your offer/.test(s1b.txt), s1b.txt.slice(0, 300));

    // Window closed 409 text.
    await pool.query(`SELECT 1`);
    await browser.close();
  } finally {
    for (const c of children) c.kill();
    await pool.end();
  }
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
  process.exitCode = failures === 0 ? 0 : 1;
}
main().catch((e) => { console.error(e); for (const c of children) c.kill(); process.exit(1); });
