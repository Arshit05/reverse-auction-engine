/// <reference lib="dom" />
// G2 gate harness (tester): production build behind a local HTTPS proxy, 1 buyer + 3 sellers in a
// real browser (Edge), dropped connection, lost ack, sequence gap, restart, cancel, close, socket
// security probes, leak scan and the NFR-01 p95 check at demo scale (5 auctions x 10 sellers).
//
// Run (from the repo root, after `npm run build`, PostgreSQL up, Node 24 on PATH):
//   G2_CERT_DIR=<dir with key.pem/cert.pem> G2_OUT_DIR=<dir> node --env-file=.env tests/e2e/g2-gate.ts
// Uses DATABASE_URL (the dev database). Creates its own buyers, sellers and auctions; prints JSON.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { seedBuyer } from '../../scripts/seed-buyer.ts';

const PORT = 3999;
const PROXY_PORT = 8443;
const ORIGIN = `https://localhost:${PROXY_PORT}`;
const BACKEND = `http://127.0.0.1:${PORT}`;
const CERT_DIR = process.env.G2_CERT_DIR ?? '';
const OUT_DIR = process.env.G2_OUT_DIR ?? '.';
const PASSWORD = `g2-${randomBytes(12).toString('base64url')}`;
const RESERVE = '981.37';
const RESERVE_PAISE = '98137';
const XSS_PRODUCT = '<img src=x onerror="window.__xss=1">G2 Steel <script>window.__xss=2</script>';
const XSS_COMPANY = '<script>window.__xss=3</script>Alpha';
const XSS_REASON = '<img src=x onerror="window.__xss=4"> supplier issue, cancelling';

type Json = Record<string, unknown>;
const results: Json[] = [];
const notes: string[] = [];
function record(id: string, pass: boolean, detail: unknown = '') {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

// ---------- server process and HTTPS proxy ----------
const serverLog = createWriteStream(join(OUT_DIR, 'g2-server.log'), { flags: 'a' });
let server: ChildProcess | null = null;

async function startServer(): Promise<number> {
  const began = Date.now();
  const env: Record<string, string | undefined> = {
    ...process.env, NODE_ENV: 'production', APP_ORIGIN: ORIGIN, PORT: String(PORT),
  };
  delete env.TEST_DATABASE_URL;
  server = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout?.pipe(serverLog, { end: false });
  server.stderr?.pipe(serverLog, { end: false });
  for (;;) {
    if (Date.now() - began > 20_000) throw new Error('server did not become healthy');
    try {
      const r = await fetch(`${BACKEND}/healthz`);
      if (r.status === 200) return Date.now() - began;
    } catch {
      /* not up yet */
    }
    await sleep(50);
  }
}

function killServer(): Promise<void> {
  const s = server;
  server = null;
  if (!s || s.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    s.once('exit', () => resolve());
    s.kill('SIGKILL'); // abrupt, like a crash
  });
}

function startProxy(): HttpsServer {
  const tls = { key: readFileSync(join(CERT_DIR, 'key.pem')), cert: readFileSync(join(CERT_DIR, 'cert.pem')) };
  const proxy = createHttpsServer(tls, (req, res) => {
    const headers = { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress ?? '', 'x-forwarded-proto': 'https' };
    const up = httpRequest({ host: '127.0.0.1', port: PORT, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  });
  proxy.on('upgrade', (req, socket, head) => {
    const up = netConnect(PORT, '127.0.0.1', () => {
      const headers: Record<string, string | string[] | undefined> = {
        ...req.headers, 'x-forwarded-for': req.socket.remoteAddress ?? '', 'x-forwarded-proto': 'https',
      };
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) {
        for (const value of Array.isArray(v) ? v : [v]) if (value !== undefined) raw += `${k}: ${value}\r\n`;
      }
      up.write(`${raw}\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  proxy.listen(PROXY_PORT, '127.0.0.1');
  return proxy;
}

// ---------- HTTP API client (direct to the backend, as if forwarded by the edge) ----------
class Api {
  cookie = '';
  readonly ip = `10.${1 + (randomBytes(1)[0]! % 250)}.${randomBytes(1)[0]}.${1 + (randomBytes(1)[0]! % 250)}`;
  lastSetCookie: string[] = [];
  async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Json | null; raw: string }> {
    const headers: Record<string, string> = { Origin: ORIGIN, 'X-Forwarded-For': this.ip, 'X-Forwarded-Proto': 'https' };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BACKEND}/api${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.lastSetCookie = res.headers.getSetCookie();
    const sid = this.lastSetCookie.find((c) => c.startsWith('__Host-sid='));
    if (sid) this.cookie = sid.split(';')[0]!;
    const raw = await res.text();
    let parsed: Json | null = null;
    try {
      parsed = raw ? (JSON.parse(raw) as Json) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed, raw };
  }
}

interface Seller {
  n: number; email: string; company: string; gstin: string; contactName: string; phone: string; api: Api; id: string;
}

function newSellerIdentity(n: number, tag: string): Omit<Seller, 'api' | 'id'> {
  const letters = 'ABCDEFGHJK';
  return {
    n,
    email: `g2.${tag}.s${n}.${randomBytes(3).toString('hex')}@example.com`,
    company: n === 1 && tag === 'main' ? XSS_COMPANY : `G2 ${tag} Traders ${n} ${randomBytes(2).toString('hex')}`,
    gstin: `27${letters[n % 10]}${letters[(n + 3) % 10]}QZP${String(1000 + n).slice(-4)}K1Z${n % 10}`,
    contactName: `Contact ${tag} ${n} ${randomBytes(2).toString('hex')}`,
    phone: `+9198${String(70000000 + n * 7919 + randomBytes(1)[0]!).slice(0, 8)}`,
  };
}

async function inviteLink(buyer: Api, auctionId: string): Promise<string> {
  const r = await buyer.call('POST', `/auctions/${auctionId}/invites`, {});
  if (r.status !== 201 && r.status !== 200) throw new Error(`invite failed ${r.status} ${r.raw}`);
  return String(r.body!.url).split('/invite/')[1]!;
}

async function acceptInvite(s: Omit<Seller, 'api' | 'id'> & { api?: Api }, token: string): Promise<Seller> {
  const api = s.api ?? new Api();
  const r = await api.call('POST', `/invites/${token}/accept`, { consent: true,
    email: s.email, password: PASSWORD,
    profile: { companyName: s.company, gstin: s.gstin, contactName: s.contactName, contactPhone: s.phone },
  });
  if (r.status !== 200) throw new Error(`accept failed ${r.status} ${r.raw}`);
  return { ...s, api, id: String(r.body!.id) };
}

async function createAuction(buyer: Api, product: string, startAt: Date, durationMin: number, reserve: string | null) {
  const r = await buyer.call('POST', '/auctions', {
    product, qty: 100, unit: 'kg', deliveryTerms: 'Delivered to plant, 7 days', ceiling: '1000.00', reserve,
    step: '1.00', startAt: startAt.toISOString(), durationMin,
  });
  if (r.status !== 201) throw new Error(`create failed ${r.status} ${r.raw}`);
  return String(r.body!.id);
}

// ---------- sockets ----------
type Sock = Socket;
const openSockets: Sock[] = [];
function openSocket(cookie: string | null, origin: string | null = ORIGIN, transport: 'websocket' | 'polling' = 'websocket'): Promise<Sock> {
  const headers: Record<string, string> = {};
  if (origin) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  const s = connectSocket(BACKEND, { transports: [transport], reconnection: false, forceNew: true, extraHeaders: headers });
  openSockets.push(s);
  return new Promise((resolve, reject) => {
    s.once('connect', () => resolve(s));
    s.once('connect_error', (e) => reject(e));
  });
}
const emitAck = (s: Sock, ev: string, payload: unknown, ms = 8000) =>
  s.timeout(ms).emitWithAck(ev, payload) as Promise<Json>;
const bidPayload = (auctionId: string, amount: unknown, extra: Json = {}) => ({
  auctionId, amount, requestId: randomUUID(), confirmedUnusual: false, ...extra,
});

// ---------- browser helpers ----------
interface WsCtl { dropAck: boolean; dropUpdate: boolean; frames: { t: number; s: string }[]; dropped: string[] }

async function routeSocket(page: Page, ctl: WsCtl) {
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const upstream = ws.connectToServer();
    ws.onMessage((m) => upstream.send(m));
    upstream.onMessage((m) => {
      const s = typeof m === 'string' ? m : m.toString('utf8');
      ctl.frames.push({ t: Date.now(), s });
      if (ctl.dropAck && /^43\d+\[/.test(s) && s.includes('"accepted":true')) {
        ctl.dropAck = false;
        ctl.dropped.push(s);
        return;
      }
      if (ctl.dropUpdate && s.startsWith('42["auction:update"')) {
        ctl.dropUpdate = false;
        ctl.dropped.push(s);
        return;
      }
      ws.send(m);
    });
  });
}

interface Watch { page: Page; ctl: WsCtl; http: string[]; csp: string[]; snapshotGets: number }

async function newWatchedPage(ctx: BrowserContext): Promise<Watch> {
  const page = await ctx.newPage();
  const w: Watch = { page, ctl: { dropAck: false, dropUpdate: false, frames: [], dropped: [] }, http: [], csp: [], snapshotGets: 0 };
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) w.csp.push(m.text());
  });
  page.on('pageerror', (e) => w.csp.push(`pageerror: ${e.message}`));
  page.on('request', (r) => {
    if (/\/api\/auctions\/[^/]+\/snapshot$/.test(new URL(r.url()).pathname)) w.snapshotGets += 1;
  });
  page.on('response', async (r) => {
    try {
      if (r.url().includes('/api/')) w.http.push(`${r.url()} ${JSON.stringify(r.headers())} ${await r.text()}`);
    } catch {
      /* body unavailable (redirect or aborted) */
    }
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e: SecurityPolicyViolationEvent) => {
      console.log(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  await routeSocket(page, w.ctl);
  return w;
}

async function uiLogin(page: Page, email: string) {
  await page.goto(`${ORIGIN}/login`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.waitForURL(/\/(buyer|seller)$/, { timeout: 10_000 });
}

/** Text of the <dd> after the <dt> with this label. */
function ddText(page: Page, label: string): Promise<string> {
  return page.evaluate((l) => {
    const dt = [...document.querySelectorAll('dt')].find((d) => d.textContent?.trim() === l);
    return dt?.nextElementSibling?.textContent ?? '';
  }, label);
}
function waitDd(page: Page, label: string, expected: string, timeout = 10_000) {
  return page.waitForFunction(
    ([l, e]) => {
      const dt = [...document.querySelectorAll('dt')].find((d) => d.textContent?.trim() === l);
      return (dt?.nextElementSibling?.textContent ?? '') === e;
    },
    [label, expected] as const,
    { timeout, polling: 'raf' },
  );
}
const waitText = (page: Page, text: string, timeout = 15_000) =>
  page.waitForFunction((t) => document.body.innerText.includes(t), text, { timeout, polling: 'raf' });
const inr = (rupees: number) => `₹${rupees.toFixed(2)}`;

async function typeBid(page: Page, amount: string) {
  await page.locator('#bid-amount').fill(amount);
  await page.getByRole('button', { name: 'Place bid' }).click();
}

// ---------- main ----------
async function main() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  const proxy = startProxy();
  let browser: Browser | null = null;
  try {
    const startupMs = await startServer();
    record('smoke.prod-start', true, { startupMs });

    // Headers and static app in production mode via HTTPS.
    const home = await fetch(`${BACKEND}/login`, { headers: { 'X-Forwarded-Proto': 'https' } });
    const csp = home.headers.get('content-security-policy') ?? '';
    record('smoke.prod-serves-spa', home.status === 200 && (await home.text()).includes('<div id="root">') , { status: home.status });
    record('sec.csp-header', csp.includes("script-src 'self'") && csp.includes("connect-src 'self' wss:") && csp.includes("frame-ancestors 'none'"), csp);

    // Buyers (seed script path), sellers via invite links.
    const buyerEmail = `g2.buyer.${randomBytes(3).toString('hex')}@example.com`;
    const buyer2Email = `g2.buyer2.${randomBytes(3).toString('hex')}@example.com`;
    await seedBuyer(pool, buyerEmail, PASSWORD);
    await seedBuyer(pool, buyer2Email, PASSWORD);
    const buyer = new Api();
    const buyer2 = new Api();
    for (const [api, email] of [[buyer, buyerEmail], [buyer2, buyer2Email]] as const) {
      const r = await api.call('POST', '/login', { email, password: PASSWORD });
      if (r.status !== 200) throw new Error(`buyer login ${r.status}`);
    }
    const loginCookie = buyer.lastSetCookie.join(' | ');
    record('sec.prod-cookie-flags', /__Host-sid=/.test(loginCookie) && /HttpOnly/i.test(loginCookie) && /Secure/i.test(loginCookie) && /SameSite=Lax/i.test(loginCookie) && /Path=\//.test(loginCookie),
      loginCookie.replace(/__Host-sid=[^;]+/, '__Host-sid=<redacted>'));

    const now = new Date(String((await pool.query('SELECT clock_timestamp() AS t')).rows[0].t));
    const liveAt = new Date(now.getTime() + 60_000);
    const A = await createAuction(buyer, XSS_PRODUCT, liveAt, 4, RESERVE);
    const B = await createAuction(buyer, 'G2 cancel target', liveAt, 10, null);
    const C = await createAuction(buyer, 'G2 restart overdue', liveAt, 2, null);

    // Sellers 1-3 approved on A, B; seller 4 pending on A; seller 5 only on C (non-invited to A).
    const ids = [1, 2, 3, 4].map((n) => newSellerIdentity(n, 'main'));
    const sellers: Seller[] = [];
    for (const s of ids) sellers.push(await acceptInvite(s, await inviteLink(buyer, A)));
    const [s1, s2, s3, s4] = sellers as [Seller, Seller, Seller, Seller];
    for (const s of [s1, s2, s3]) await acceptInvite(s, await inviteLink(buyer, B));
    const s5 = await acceptInvite(newSellerIdentity(5, 'main'), await inviteLink(buyer, C));
    await acceptInvite(s1, await inviteLink(buyer, C));
    await inviteLink(buyer, C); // third unexpired link
    for (const s of [s1, s2, s3]) {
      const r = await buyer.call('POST', `/auctions/${A}/sellers/${s.id}/approve`, {});
      if (r.status >= 300) throw new Error(`approve ${r.status} ${r.raw}`);
    }
    for (const id of [A, B, C]) {
      const r = await buyer.call('POST', `/auctions/${id}/publish`, {});
      if (r.status >= 300) throw new Error(`publish ${r.status} ${r.raw}`);
    }
    for (const s of [s1, s2, s3]) {
      const r = await s.api.call('POST', `/auctions/${B}/accept-rules`, { tcVersion: 'v0-placeholder' });
      if (r.status !== 204) throw new Error(`rules B ${r.status}`);
    }
    // Rejected seller probe on B is not set up; pending seller s4 on A covers SEC-013.

    // ---------- Socket security probes (SEC-010/011/015/040/046) ----------
    const probe = async (id: string, fn: () => Promise<boolean | [boolean, unknown]>) => {
      try {
        const out = await fn();
        const [pass, detail] = Array.isArray(out) ? out : [out, ''];
        record(id, pass, detail);
      } catch (e) {
        record(id, false, `threw ${(e as Error).message}`);
      }
    };
    const rejects = (p: Promise<unknown>) => p.then(() => false, () => true);
    await probe('sec.sock.no-cookie-rejected', () => rejects(openSocket(null)));
    await probe('sec.sock.foreign-origin-rejected', () => rejects(openSocket(s1.api.cookie, 'https://evil.example')));
    await probe('sec.sock.lookalike-origin-rejected', () => rejects(openSocket(s1.api.cookie, `${ORIGIN}.evil.example`)));
    await probe('sec.sock.http-origin-rejected', () => rejects(openSocket(s1.api.cookie, `http://localhost:${PROXY_PORT}`)));
    await probe('sec.sock.no-origin-polling-rejected', () => rejects(openSocket(s1.api.cookie, null, 'polling')));
    await probe('sec.sock.forged-cookie-rejected', () => rejects(openSocket(`__Host-sid=s%3A${randomBytes(24).toString('base64url')}.abc`)));
    const s5sock = await openSocket(s5.api.cookie);
    await probe('sec.sock.non-invited-join-404', async () => {
      const ack = await emitAck(s5sock, 'join_auction', { auctionId: A });
      return [ack.ok === false && ack.error === 'not_found', ack];
    });
    const b2sock = await openSocket(buyer2.cookie);
    await probe('sec.sock.other-buyer-join-403', async () => {
      const ack = await emitAck(b2sock, 'join_auction', { auctionId: A });
      return [ack.ok === false && (ack.error === 'forbidden' || ack.error === 'not_found'), ack];
    });
    await probe('sec.sock.join-invalid-id', async () => {
      const ack = await emitAck(s5sock, 'join_auction', { auctionId: "1' OR 1=1--" });
      return [ack.ok === false && ack.error === 'invalid_input', ack];
    });
    const s4sock = await openSocket(s4.api.cookie);
    const s4updates: string[] = [];
    s4sock.on('auction:update', (u: unknown) => s4updates.push(JSON.stringify(u)));
    const s4join = await emitAck(s4sock, 'join_auction', { auctionId: A });
    const s4snap = JSON.stringify(s4join);
    await probe('sec.sock.pending-seller-restricted', async () => [
      s4join.ok === true && s4snap.includes('"view":"seller_restricted"') && !/l1Paise|ownRank|feed|nextValidPaise|ceilingPaise/.test(s4snap),
      s4snap.slice(0, 300),
    ]);

    // ---------- Browsers: 1 buyer + 3 sellers on A ----------
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const ctxs: BrowserContext[] = [];
    const mk = async () => {
      const c = await browser!.newContext({ ignoreHTTPSErrors: true });
      ctxs.push(c);
      return c;
    };
    const bCtx = await mk();
    const sCtx = [await mk(), await mk(), await mk()];
    const bw = await newWatchedPage(bCtx);
    const sw = await Promise.all(sCtx.map((c) => newWatchedPage(c)));
    await uiLogin(bw.page, buyerEmail);
    for (let i = 0; i < 3; i += 1) await uiLogin(sw[i]!.page, sellers[i]!.email);
    const browserCookies = await sCtx[0]!.cookies();
    record('sec.browser-cookie', browserCookies.some((c) => c.name === '__Host-sid' && c.secure && c.httpOnly && c.sameSite === 'Lax'),
      browserCookies.map((c) => ({ name: c.name, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite })));
    await bw.page.goto(`${ORIGIN}/buyer/auctions/${A}/live`);
    for (const w of sw) await w.page.goto(`${ORIGIN}/seller/auctions/${A}/live`);
    for (const w of [bw, ...sw]) await waitText(w.page, 'Connected. Updates are live.');
    record('e2e.rooms-connect-prod-csp', true, 'buyer + 3 sellers connected over wss through CSP');

    // XSS in product and company render as text.
    const xssState = await Promise.all([bw, ...sw].map((w) => w.page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null)));
    const productShown = await sw[0]!.page.locator('h1').innerText();
    const companyShown = await bw.page.evaluate(() => document.body.innerText.includes('<script>window.__xss=3</script>Alpha'));
    record('sec.xss-product-company-as-text', xssState.every((x) => x === null) && productShown === XSS_PRODUCT && companyShown,
      { xssState, productShown, companyShown });

    // Rules + T&C via UI for each seller (FR-25/FR-30).
    const tcLabel = await sw[0]!.page.evaluate(() => document.body.innerText.includes('PLACEHOLDER, NOT LEGAL ADVICE'));
    for (const w of sw) {
      await w.page.getByLabel(/I have read and accept the rules and terms/).check();
      await w.page.getByRole('button', { name: 'Accept' }).click();
      await w.page.locator('#bid-amount').waitFor({ timeout: 10_000 });
    }
    // D-4: the audit hash matches the served document, and the seller's page shows all of that text.
    const served = await s1.api.call('GET', `/auctions/${A}/terms`);
    const servedSha = createHash('sha256').update(served.raw, 'utf8').digest('hex');
    const shown = await sw[0]!.page.evaluate(() => document.body.textContent ?? '');
    const doc = served.body as unknown as { notice: string; rules: string[]; terms: string[] };
    const unshown = [doc.notice, ...doc.rules, ...doc.terms].filter((line) => !shown.includes(line));
    record('d4.served-terms-shown-to-seller', served.status === 200 && unshown.length === 0, { sha256: servedSha, unshown });
    const audit = await pool.query(
      `SELECT actor_user_id, ip, data FROM audit_events WHERE type = 'rules_accepted' AND auction_id = $1`, [A],
    );
    record('fr30.tc-acceptance-audited', tcLabel && audit.rows.length === 3 && audit.rows.every((r) => r.ip && r.data.tcVersion === 'v0-placeholder' && r.data.acceptedAt && r.data.tcSha256 === servedSha),
      audit.rows.map((r) => ({ ip: r.ip ? 'set' : null, data: r.data })));

    // Wait until live.
    await Promise.all([bw, ...sw].map((w) => waitText(w.page, 'Time left', 90_000))).catch(async (e) => {
      for (const w of [bw, ...sw]) console.log('DEBUG page text:', (await w.page.innerText('body')).replace(/\s+/g, ' ').slice(0, 400));
      throw e;
    });
    await probe('fr20m.no-bids-yet', async () => (await sw[0]!.page.innerText('body')).includes('No bids yet.'));

    // Pending, non-invited, buyer and hostile bids over the socket (SEC criterion 4/5).
    await probe('sec.sock.pending-cannot-bid', async () => {
      const o = await emitAck(s4sock, 'place_bid', bidPayload(A, '999.00'));
      return [o.accepted === false && o.reason === 'not_approved', o];
    });
    await probe('sec.sock.non-invited-cannot-bid', async () => {
      const o = await emitAck(s5sock, 'place_bid', bidPayload(A, '999.00'));
      return [o.accepted === false && o.reason === 'not_invited', o];
    });
    const buyerSock = await openSocket(buyer.cookie);
    await probe('sec.sock.buyer-cannot-bid', async () => {
      const o = await emitAck(buyerSock, 'place_bid', bidPayload(A, '999.00'));
      return [o.accepted === false, o];
    });
    const s3sock = await openSocket(s3.api.cookie);
    const hostile: [string, unknown][] = [
      ['over-ceiling', bidPayload(A, '1000.01')], ['3-decimals', bidPayload(A, '999.999')], ['negative', bidPayload(A, '-5')],
      ['huge', bidPayload(A, '999999999999999999')], ['number-type', bidPayload(A, 999)], ['extra-key', bidPayload(A, '999.00', { sellerId: s1.id })],
      ['bad-request-id', { ...bidPayload(A, '999.00'), requestId: 'x' }], ['zero', bidPayload(A, '0')], ['exp', bidPayload(A, '1e2')],
    ];
    const hostileOut: Json = {};
    for (const [name, p] of hostile) {
      const o = await emitAck(s3sock, 'place_bid', p);
      hostileOut[name] = o.accepted === false ? o.reason : 'ACCEPTED';
      await sleep(220); // stay under 5/s
    }
    record('sec.sock.hostile-bids-rejected', Object.values(hostileOut).every((v) => v !== 'ACCEPTED'), hostileOut);
    const bidsAfterHostile = Number((await pool.query('SELECT count(*) FROM bids WHERE auction_id = $1', [A])).rows[0].count);
    record('sec.sock.hostile-no-rows', bidsAfterHostile === 0, { bids: bidsAfterHostile });

    // ---------- Browser bid series: bid-to-visible latency in the DOM ----------
    const series = [990, 989, 988, 987, 986, 985, 984, 983];
    const domLatency: number[] = [];
    for (let i = 0; i < series.length; i += 1) {
      const who = i % 3;
      const amt = series[i]!;
      const others = [bw, ...sw.filter((_, k) => k !== who)];
      const t0 = Date.now();
      await typeBid(sw[who]!.page, amt.toFixed(2));
      const waits = others.map((w) =>
        (w === bw ? waitDd(w.page, 'Best price', inr(amt)) : waitDd(w.page, 'Lowest price (L1)', inr(amt))).then(() => Date.now() - t0));
      const ownAccepted = waitText(sw[who]!.page, `Bid accepted: ${inr(amt)}`).then(() => Date.now() - t0);
      const lat = await Promise.all([...waits, ownAccepted]);
      domLatency.push(...lat.slice(0, -1));
      if (i === 1) {
        await probe('fr20m.outbid-line', async () => (await sw[0]!.page.innerText('body')).includes('You have been outbid. Your rank is 2.'));
      }
    }
    record('nfr01.browser-dom-latency', pct(domLatency, 95) < 500, {
      samples: domLatency.length, p50: pct(domLatency, 50), p95: pct(domLatency, 95), max: Math.max(...domLatency),
    });
    // Buyer ranking shows 3 sellers with names; savings computed.
    await probe('fr07.buyer-ranking', async () => {
      const body = await bw.page.innerText('body');
      return [body.includes(s2.company) && body.includes(s3.company) && (await ddText(bw.page, 'Best price')) === inr(983), (await ddText(bw.page, 'Savings against ceiling'))];
    });
    // Rejected state: S3 bids equal to L1.
    await typeBid(sw[2]!.page, '983.00');
    await probe('fr10.rejected-with-prefill', async () => {
      await waitText(sw[2]!.page, 'rejected.');
      const v = await sw[2]!.page.locator('#bid-amount').inputValue();
      return [v === '982.00', { prefilled: v }];
    });

    // ---------- Dropped connection (seller 2 goes offline) ----------
    await sCtx[1]!.setOffline(true);
    await waitText(sw[1]!.page, 'Disconnected or catching up');
    const disabled = await sw[1]!.page.getByRole('button', { name: 'Place bid' }).isDisabled();
    await typeBid(sw[0]!.page, '982.00');
    await waitDd(bw.page, 'Best price', inr(982));
    const staleWhileOffline = await ddText(sw[1]!.page, 'Lowest price (L1)');
    await sCtx[1]!.setOffline(false);
    const tReconnect = Date.now();
    await waitText(sw[1]!.page, 'Connected. Updates are live.', 20_000);
    await waitDd(sw[1]!.page, 'Lowest price (L1)', inr(982));
    record('fr14.dropped-connection', disabled && staleWhileOffline === inr(983), {
      bidButtonDisabledWhileOffline: disabled, l1WhileOffline: staleWhileOffline, reconnectMs: Date.now() - tReconnect,
    });

    // ---------- Sequence gap: drop one update to seller 3, next update must trigger a snapshot fetch ----------
    const gets0 = sw[2]!.snapshotGets;
    sw[2]!.ctl.dropUpdate = true;
    await typeBid(sw[0]!.page, '981.00');
    await waitDd(bw.page, 'Best price', inr(981));
    await sleep(300);
    const afterDrop = await ddText(sw[2]!.page, 'Lowest price (L1)');
    await typeBid(sw[0]!.page, '980.00');
    await waitDd(sw[2]!.page, 'Lowest price (L1)', inr(980));
    await sleep(300);
    record('fr13.gap-resync', sw[2]!.ctl.dropped.length === 1 && afterDrop === inr(982) && sw[2]!.snapshotGets > gets0, {
      droppedFrames: sw[2]!.ctl.dropped.length, l1AfterDrop: afterDrop, snapshotGets: sw[2]!.snapshotGets - gets0,
    });

    // ---------- Lost ack: seller 2's accepted ack is dropped; retry with the same amount ----------
    sw[1]!.ctl.dropAck = true;
    await typeBid(sw[1]!.page, '979.00');
    await waitText(sw[1]!.page, 'No reply for your bid', 15_000);
    await waitText(sw[1]!.page, 'Connected. Updates are live.', 20_000);
    await waitDd(sw[1]!.page, 'Your best bid', inr(979));
    await typeBid(sw[1]!.page, '979.00');
    const retryText = await Promise.race([
      waitText(sw[1]!.page, `Bid accepted: ${inr(979)}`).then(() => 'accepted'),
      waitText(sw[1]!.page, 'rejected.').then(() => 'rejected'),
    ]);
    const dup = await pool.query(
      `SELECT count(*)::int AS n FROM bids WHERE auction_id = $1 AND seller_id = $2 AND amount_paise = 97900`, [A, s2.id],
    );
    const reqs = await pool.query(
      `SELECT count(*)::int AS n FROM bid_requests WHERE auction_id = $1 AND seller_id = $2`, [A, s2.id],
    ).catch(() => ({ rows: [{ n: -1 }] }));
    record('fr09.lost-ack-retry-idempotent', sw[1]!.ctl.dropped.length === 1 && retryText === 'accepted' && dup.rows[0].n === 1, {
      droppedAcks: sw[1]!.ctl.dropped.length, retryShown: retryText, bidsAt979: dup.rows[0].n, sellerBidRequests: reqs.rows[0].n,
    });

    // ---------- Socket rate limits and sockets per user (SEC-046) ----------
    await probe('sec.sock.bid-flood-limited', async () => {
      const outs = await Promise.all(Array.from({ length: 25 }, () => emitAck(s3sock, 'place_bid', bidPayload(A, 'x'))));
      const limited = outs.filter((o) => o.reason === 'rate_limited').length;
      // Another user is unaffected.
      const other = await emitAck(s5sock, 'join_auction', { auctionId: C });
      return [limited >= 10 && other.ok === true, { limited, otherUserJoin: other.ok }];
    });
    await probe('sec.sock.max-3-per-user-per-auction', async () => {
      const extra = [await openSocket(s3.api.cookie), await openSocket(s3.api.cookie), await openSocket(s3.api.cookie)];
      const acks = [];
      for (const x of extra) acks.push(await emitAck(x, 'join_auction', { auctionId: A }));
      for (const x of extra) x.disconnect();
      return [acks.some((a) => a.error === 'rate_limited'), acks.map((a) => a.ok ?? a.error)];
    });
    await probe('sec.sock.oversize-frame-disconnects', async () => {
      const x = await openSocket(s3.api.cookie);
      const closed = new Promise<string>((r) => x.once('disconnect', (reason) => r(reason)));
      x.emit('join_auction', { auctionId: A, pad: 'x'.repeat(20_000) });
      const reason = await Promise.race([closed, sleep(3000).then(() => 'still-connected')]);
      return [reason !== 'still-connected', reason];
    });
    await probe('sec.sock.logout-ends-socket', async () => {
      const temp = new Api();
      const r = await temp.call('POST', '/login', { email: s5.email, password: PASSWORD });
      const x = await openSocket(temp.cookie);
      const before = await emitAck(x, 'join_auction', { auctionId: C });
      await temp.call('POST', '/logout', {});
      const after = await emitAck(x, 'join_auction', { auctionId: C }).catch((e: Error) => ({ ok: false, error: e.message }));
      await sleep(200);
      return [r.status === 200 && before.ok === true && after.ok === false && !x.connected, { before: before.ok, after, connected: x.connected }];
    });

    // ---------- Restart: kill the server before C ends, start after; A keeps end time ----------
    const cRow0 = (await pool.query('SELECT end_at, state FROM auctions WHERE id = $1', [C])).rows[0];
    const cEnd = new Date(cRow0.end_at).getTime();
    const before = (await pool.query(
      `SELECT end_at, seq, ext_count, (SELECT count(*) FROM bids WHERE auction_id = a.id)::int AS bids FROM auctions a WHERE id = $1`, [A],
    )).rows[0];
    const dbNow = () => pool.query('SELECT clock_timestamp() AS t').then((r) => new Date(String(r.rows[0].t)).getTime());
    while ((await dbNow()) < cEnd - 6000) await sleep(250);
    if ((await dbNow()) >= cEnd) notes.push('restart started after C end: overdue-close timing not meaningful');
    await killServer();
    await Promise.all([bw, ...sw].map((w) => waitText(w.page, 'Disconnected or catching up', 15_000)));
    const bannerDuringOutage = true;
    while ((await dbNow()) < cEnd + 3000) await sleep(250);
    const restartMs = await startServer();
    const tUp = await dbNow();
    let cRow = (await pool.query('SELECT state, end_at, closed_at FROM auctions WHERE id = $1', [C])).rows[0];
    for (let k = 0; k < 40 && cRow.state === 'live'; k += 1) {
      await sleep(100);
      cRow = (await pool.query('SELECT state, end_at, closed_at FROM auctions WHERE id = $1', [C])).rows[0];
    }
    const after = (await pool.query(
      `SELECT end_at, seq, ext_count, (SELECT count(*) FROM bids WHERE auction_id = a.id)::int AS bids FROM auctions a WHERE id = $1`, [A],
    )).rows[0];
    record('nfr03.restart-keeps-end-time', new Date(before.end_at).getTime() === new Date(after.end_at).getTime() && before.seq === after.seq && before.bids === after.bids, {
      endBefore: before.end_at, endAfter: after.end_at, seqBefore: before.seq, seqAfter: after.seq, bidsBefore: before.bids, bidsAfter: after.bids, restartMs,
    });
    record('fr15.overdue-closed-on-startup', cRow.state === 'no_bids' && new Date(cRow.end_at).getTime() === new Date(cRow0.end_at).getTime(), {
      state: cRow.state, endUnchanged: new Date(cRow.end_at).getTime() === cEnd, closedAfterUpMs: new Date(cRow.closed_at).getTime() - tUp,
    });
    const tRe = Date.now();
    await Promise.all([bw, ...sw].map((w) => waitText(w.page, 'Connected. Updates are live.', 30_000)));
    const reconnectAllMs = Date.now() - tRe;
    const l1s = await Promise.all(sw.map((w) => ddText(w.page, 'Lowest price (L1)')));
    record('fr14.reconnect-after-restart', bannerDuringOutage && l1s.every((l) => l === inr(979)), { reconnectAllMs, l1s });
    // Bid after restart (not an L1 change, so no extension) is visible to the buyer.
    await typeBid(sw[2]!.page, '983.50');
    await probe('e2e.bid-after-restart', async () => {
      await waitText(sw[2]!.page, `Bid accepted: ${inr(983.5)}`);
      await waitText(bw.page, inr(983.5));
      return true;
    });

    // ---------- Cancel B in the buyer UI while seller 1 watches (FR-17, XSS in reason) ----------
    const s1b = await newWatchedPage(sCtx[0]!);
    await s1b.page.goto(`${ORIGIN}/seller/auctions/${B}/live`);
    await waitText(s1b.page, 'Connected. Updates are live.');
    const bb = await newWatchedPage(bCtx);
    await bb.page.goto(`${ORIGIN}/buyer/auctions/${B}/live`);
    await waitText(bb.page, 'Connected. Updates are live.');
    await bb.page.locator('#cancel-reason').fill('short');
    await bb.page.getByRole('button', { name: 'Cancel auction' }).click();
    const shortBlocked = await bb.page.evaluate(() => !document.body.innerText.includes('Yes, cancel the auction'));
    await bb.page.locator('#cancel-reason').fill(XSS_REASON);
    await bb.page.getByRole('button', { name: 'Cancel auction' }).click();
    await bb.page.getByRole('button', { name: 'Yes, cancel the auction' }).click();
    const tCancel = Date.now();
    await waitText(s1b.page, `Auction cancelled. Reason: ${XSS_REASON}`);
    const cancelVisibleMs = Date.now() - tCancel;
    const xssB = await s1b.page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null);
    const s1sockB = await openSocket(s1.api.cookie);
    const cancelledBid = await emitAck(s1sockB, 'place_bid', bidPayload(B, '900.00'));
    record('fr17.cancel-live-ui', shortBlocked && xssB === null && cancelledBid.reason === 'cancelled', {
      shortReasonBlocked: shortBlocked, cancelVisibleMs, xss: xssB, bidAfterCancel: cancelledBid.reason,
    });

    // ---------- NFR-01: 5 auctions x 10 sellers over sockets ----------
    const perf = await perfPhase(pool, buyer);
    record('nfr01.p95-bid-to-visible', perf.p95 < 500, perf);

    // ---------- Close of A ----------
    const aEnd = new Date((await pool.query('SELECT end_at FROM auctions WHERE id = $1', [A])).rows[0].end_at).getTime();
    while ((await dbNow()) < aEnd) await sleep(250);
    await Promise.all([bw, ...sw].map((w) => waitText(w.page, 'This auction is no longer open for bids', 15_000)));
    const aRow = (await pool.query(
      `SELECT state, end_at, closed_at, ext_count, (SELECT count(*) FROM awards WHERE auction_id = a.id)::int AS awards FROM auctions a WHERE id = $1`, [A],
    )).rows[0];
    const closeLagMs = new Date(aRow.closed_at).getTime() - new Date(aRow.end_at).getTime();
    record('fr15.close-within-1s', closeLagMs >= 0 && closeLagMs < 1000 && aRow.state === 'awarded' && aRow.awards === 1, {
      state: aRow.state, closeLagMs, extCount: aRow.ext_count, awards: aRow.awards,
    });
    const s3late = await openSocket(s3.api.cookie); // sockets opened before the restart are gone
    const late = await emitAck(s3late, 'place_bid', bidPayload(A, '950.00')).catch((e: Error) => ({ reason: e.message }));
    record('sec.sock.bid-after-end-rejected', (late as Json).reason === 'ended', late);
    const s4closed = await emitAck(await openSocket(s4.api.cookie), 'join_auction', { auctionId: A }).catch(() => ({}));

    // ---------- Leak scan over everything each seller received ----------
    const secrets = (except: Seller) =>
      [...sellers, s5].filter((s) => s !== except).flatMap((s) => [s.id, s.email, s.company, s.gstin, s.contactName, s.phone, s.gstin.slice(0, 10)])
        .concat([RESERVE_PAISE, RESERVE, buyerEmail]);
    const leaks: Json[] = [];
    const scan = (who: Seller, label: string, text: string) => {
      for (const sec of secrets(who)) {
        if (text.includes(sec) || text.includes(JSON.stringify(sec).slice(1, -1))) leaks.push({ who: who.n, label, found: sec.slice(0, 12) });
      }
    };
    sw.forEach((w, i) => {
      scan(sellers[i]!, 'ws', w.ctl.frames.map((f) => f.s).join('\n'));
      scan(sellers[i]!, 'http', w.http.join('\n'));
    });
    scan(s1, 'ws-B', s1b.ctl.frames.map((f) => f.s).join('\n'));
    scan(s1, 'http-B', s1b.http.join('\n'));
    scan(s4, 'pending-socket', s4updates.join('\n') + s4snap + JSON.stringify(s4closed));
    const s4priced = s4updates.some((u) => /l1Paise|ownRank|"feed"|nextValidPaise/.test(u));
    record('sec.leak-scan-sellers', leaks.length === 0 && !s4priced, {
      framesScanned: sw.reduce((n, w) => n + w.ctl.frames.length, 0), httpScanned: sw.reduce((n, w) => n + w.http.length, 0),
      pendingUpdates: s4updates.length, pendingGotPrices: s4priced, leaks,
    });
    const cspAll = [bw, ...sw, s1b, bb].flatMap((w) => w.csp);
    record('sec.csp-no-violations', cspAll.length === 0, cspAll.slice(0, 5));
    const xssEnd = await Promise.all([bw, ...sw].map((w) => w.page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null)));
    record('sec.xss-none-fired', xssEnd.every((x) => x === null), xssEnd);

    // Memory after the run.
    const pid = server?.pid;
    if (pid) {
      const ps = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: 'utf8' });
      notes.push(`server working set after run: ${Math.round(Number(ps.stdout.trim()) / 1048576)} MB`);
    }
    notes.push(`secrets for log scan: password, cookies`);
    writeFileSync(join(OUT_DIR, 'g2-scan-terms.json'), JSON.stringify({ password: PASSWORD, gstins: [...sellers, s5].map((s) => s.gstin) }));
  } finally {
    for (const s of openSockets) s.disconnect();
    await browser?.close().catch(() => undefined);
    await killServer();
    proxy.close();
    await pool.end();
    serverLog.end();
    writeFileSync(join(OUT_DIR, 'g2-results.json'), JSON.stringify({ results, notes }, null, 2));
    console.log(JSON.stringify({ failed: results.filter((r) => !r.pass).map((r) => r.id), notes }, null, 2));
  }
}

async function perfPhase(pool: pg.Pool, buyer: Api) {
  const now = new Date(String((await pool.query('SELECT clock_timestamp() AS t')).rows[0].t));
  const start = new Date(now.getTime() + 60_000);
  const auctions: string[] = [];
  for (let i = 0; i < 5; i += 1) auctions.push(await createAuction(buyer, `G2 perf ${i}`, start, 30, null));
  const sellers: Seller[] = [];
  for (let n = 0; n < 10; n += 1) {
    const ident = newSellerIdentity(100 + n, 'perf');
    let s: Seller | null = null;
    for (const a of auctions) s = await acceptInvite(s ?? ident, await inviteLink(buyer, a));
    sellers.push(s!);
  }
  for (const s of sellers) await buyer.call('POST', `/auctions/${auctions[0]}/sellers/${s.id}/approve`, {});
  for (const a of auctions) {
    const r = await buyer.call('POST', `/auctions/${a}/publish`, {});
    if (r.status >= 300) throw new Error(`perf publish ${r.status} ${r.raw}`);
    for (const s of sellers) await s.api.call('POST', `/auctions/${a}/accept-rules`, { tcVersion: 'v0-placeholder' });
  }
  // One socket per seller per auction, plus the buyer per auction.
  interface Member { sock: Sock; arrivals: Map<number, number>; next: number | null; sellerIdx: number }
  const rooms = new Map<string, Member[]>();
  for (const a of auctions) {
    const members: Member[] = [];
    for (let i = -1; i < sellers.length; i += 1) {
      const sock = await openSocket(i < 0 ? buyer.cookie : sellers[i]!.api.cookie);
      const m: Member = { sock, arrivals: new Map(), next: null, sellerIdx: i };
      sock.on('auction:update', (u: { seq: number; snapshot: { nextValidPaise?: number | null } }) => {
        const t = performance.now();
        if (!m.arrivals.has(u.seq)) m.arrivals.set(u.seq, t);
        if (u.snapshot.nextValidPaise !== undefined) m.next = u.snapshot.nextValidPaise;
      });
      const ack = await emitAck(sock, 'join_auction', { auctionId: a });
      if (ack.ok !== true) throw new Error(`perf join ${JSON.stringify(ack)}`);
      m.next = ((ack.update as Json).snapshot as Json).nextValidPaise as number | null ?? null;
      members.push(m);
    }
    rooms.set(a, members);
  }
  while (Date.now() < start.getTime() + 1500) await sleep(200);
  const bids: { a: string; seq: number; t0: number; ackMs: number; bidder: number }[] = [];
  const rejections: Record<string, number> = {};
  const runMs = 30_000;
  const end = Date.now() + runMs;
  const loops = [...rooms.entries()].flatMap(([a, members]) =>
    members.filter((m) => m.sellerIdx >= 0).map(async (m) => {
      await sleep(Math.random() * 3000);
      while (Date.now() < end) {
        const next = m.next ?? 100000;
        const t0 = performance.now();
        const o = await emitAck(m.sock, 'place_bid', bidPayload(a, (next / 100).toFixed(2))).catch(() => null);
        const ackMs = performance.now() - t0;
        if (o?.accepted === true) bids.push({ a, seq: o.seq as number, t0, ackMs, bidder: m.sellerIdx });
        else rejections[String(o?.reason ?? 'timeout')] = (rejections[String(o?.reason ?? 'timeout')] ?? 0) + 1;
        await sleep(2000 + Math.random() * 2000);
      }
    }));
  const lagProbe: number[] = [];
  const lagTimer = setInterval(() => {
    const t = performance.now();
    setImmediate(() => lagProbe.push(performance.now() - t));
  }, 200);
  await Promise.all(loops);
  clearInterval(lagTimer);
  await sleep(1500);
  const visible: number[] = [];
  let missing = 0;
  for (const b of bids) {
    for (const m of rooms.get(b.a)!) {
      if (m.sellerIdx === b.bidder) continue;
      let first = Infinity;
      for (const [seq, t] of m.arrivals) if (seq >= b.seq && t < first) first = t;
      if (first === Infinity) missing += 1;
      else visible.push(first - b.t0);
    }
  }
  const acks = bids.map((b) => b.ackMs);
  for (const a of auctions) await buyer.call('POST', `/auctions/${a}/cancel`, { reason: 'G2 perf run finished, cleanup' });
  for (const ms of rooms.values()) for (const m of ms) m.sock.disconnect();
  return {
    auctions: 5, sellersPerAuction: 10, runSec: runMs / 1000, acceptedBids: bids.length, bidsPerSec: +(bids.length / (runMs / 1000)).toFixed(1),
    rejections, deliveries: visible.length, missingDeliveries: missing,
    p50: +pct(visible, 50).toFixed(1), p95: +pct(visible, 95).toFixed(1), p99: +pct(visible, 99).toFixed(1), max: +Math.max(...visible).toFixed(1),
    ackP50: +pct(acks, 50).toFixed(1), ackP95: +pct(acks, 95).toFixed(1), clientEventLoopLagP95: +pct(lagProbe, 95).toFixed(1),
  };
}

main().catch((e: unknown) => {
  console.error('HARNESS ERROR', (e as Error).stack);
  process.exitCode = 1;
});
