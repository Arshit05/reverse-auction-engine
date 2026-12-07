/// <reference lib="dom" />
// T22 gate harness (tester): T16 approvals findable + pendingCount (CR-2), T17 invite list/revoke/replace,
// T18 publish explanation + confirm, T19 seller "Closed, no winner", leak scan, revoked == expired.
// Real Edge (headless) against the built app served over HTTP in development mode.
// Run: npm run build, then  node --env-file=.env tests/e2e/t22-gate.ts   (Node 24, PostgreSQL up). Prints PASS/FAIL lines.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chromium, type Browser, type Locator, type Page } from '@playwright/test';
import pg from 'pg';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { seedBuyer } from '../../scripts/seed-buyer.ts';

const PORT = Number(process.env.E2E_API_PORT ?? 3000); // API; Vite (E2E_WEB_PORT, default 5173) serves the web app and proxies to it
const ORIGIN = `http://localhost:${process.env.E2E_WEB_PORT ?? 5173}`;
const PASSWORD = `t22-${randomBytes(12).toString('base64url')}`;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function record(id: string, pass: boolean, detail: unknown = '') {
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

let server: ChildProcess | null = null;
let vite: ChildProcess | null = null;
async function startServer() {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'development', APP_ORIGIN: ORIGIN, PORT: String(PORT) };
  delete env.TEST_DATABASE_URL;
  server = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'tests/e2e/vite.e2e.config.ts'], { stdio: 'ignore' });
  let log = '';
  server.stdout?.on('data', (d) => (log += d));
  server.stderr?.on('data', (d) => (log += d));
  for (let i = 0; i < 200; i += 1) {
    try {
      if ((await fetch(`http://localhost:${PORT}/healthz`)).status === 200 && (await fetch(`${ORIGIN}/login`)).status === 200) return () => log;
    } catch { /* not yet */ }
    await sleep(100);
  }
  throw new Error('server did not start');
}

class Api {
  cookie = '';
  readonly ip = `10.${1 + (randomBytes(1)[0]! % 250)}.${randomBytes(1)[0]}.${1 + (randomBytes(1)[0]! % 250)}`; // distinct client IP: sign-up limits are per IP (SEC-082)
  async call(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { Origin: ORIGIN, 'X-Forwarded-For': this.ip };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res = await fetch(`${ORIGIN}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (let i = 0; i < 40 && res.status === 429; i += 1) {
      await sleep(2000);
      res = await fetch(`${ORIGIN}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    }
    const sc = res.headers.getSetCookie()[0];
    if (sc) this.cookie = sc.split(';')[0]!;
    const raw = await res.text();
    let parsed: Json | null = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed, raw };
  }
}

interface Seller { email: string; api: Api; id: string; company: string; profile: Json }
let sellerSeq = 0;
function identity() {
  sellerSeq += 1;
  const n = sellerSeq;
  const L = 'ABCDEFGHJK';
  return {
    email: `t22.s${n}.${randomBytes(3).toString('hex')}@example.com`,
    company: `T22 Traders ${n} ${randomBytes(2).toString('hex')}`,
    gstin: `27${L[n % 10]}${L[(n + 3) % 10]}QZP${String(2000 + n).slice(-4)}K1Z${n % 10}`,
    contactName: `Contact ${n} ${randomBytes(2).toString('hex')}`,
    phone: `+9198${String(60000000 + n * 7919 + randomBytes(1)[0]!).slice(0, 8)}`,
  };
}
async function newInvite(buyer: Api, auctionId: string, body: Json = {}) {
  const r = await buyer.call('POST', `/auctions/${auctionId}/invites`, body);
  if (r.status !== 201) throw new Error(`invite ${r.status} ${r.raw}`);
  return { id: String(r.body!.id), token: String(r.body!.url).split('/invite/')[1]!, body: r.body! };
}
async function join(buyer: Api, auctionId: string): Promise<Seller> {
  const idn = identity();
  const tok = (await newInvite(buyer, auctionId)).token;
  const api = new Api();
  const r = await api.call('POST', `/invites/${tok}/accept`, { consent: true,
    email: idn.email, password: PASSWORD,
    profile: { companyName: idn.company, gstin: idn.gstin, contactName: idn.contactName, contactPhone: idn.phone },
  });
  if (r.status !== 200) throw new Error(`accept ${r.status} ${r.raw}`);
  return { email: idn.email, api, id: String(r.body!.id), company: idn.company, profile: { companyName: idn.company, gstin: idn.gstin, contactName: idn.contactName, contactPhone: idn.phone } };
}
async function createAuction(buyer: Api, product: string, startAt: Date, durationMin: number, reserve: string | null) {
  const r = await buyer.call('POST', '/auctions', {
    product, qty: 100, unit: 'kg', deliveryTerms: 'Delivered to plant, 7 days', ceiling: '1000.00', reserve,
    step: '1.00', startAt: startAt.toISOString(), durationMin,
  });
  if (r.status !== 201) throw new Error(`create ${r.status} ${r.raw}`);
  return String(r.body!.id);
}
const bidPayload = (auctionId: string, amount: string) => ({ auctionId, amount, requestId: randomUUID(), confirmedUnusual: false });

async function login(page: Page, email: string) {
  await page.goto(`${ORIGIN}/login`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.waitForURL(/\/(buyer|seller)$/, { timeout: 10_000 });
}
const waitText = (page: Page, text: string, timeout = 15_000) =>
  page.waitForFunction((t) => document.body.innerText.includes(t), text, { timeout, polling: 'raf' });

/** Card (section) for an auction product. */
const card = (page: Page, product: string) => page.locator('section', { has: page.getByRole('heading', { level: 2, name: product }) });

async function main() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  let browser: Browser | null = null;
  const sockets: Socket[] = [];
  try {
    const getLog = await startServer();
    const buyerEmail = `t22.buyer.${randomBytes(3).toString('hex')}@example.com`;
    await seedBuyer(pool, buyerEmail, PASSWORD);
    const buyer = new Api();
    if ((await buyer.call('POST', '/login', { email: buyerEmail, password: PASSWORD })).status !== 200) throw new Error('buyer login');
    const now = new Date(String((await pool.query('SELECT clock_timestamp() AS t')).rows[0].t));

    // ---------- Closing auctions for the seller view (T19) ----------
    const startClose = new Date(now.getTime() + 75_000);
    const N = await createAuction(buyer, 'T22 Zero Bidders Auction', startClose, 1, null);
    const R = await createAuction(buyer, 'T22 Floor Auction', startClose, 1, '900.00');
    const closeSellers: Seller[] = [];
    for (let i = 0; i < 3; i += 1) {
      const s = await join(buyer, N);
      const tok = (await newInvite(buyer, R)).token;
      const r = await s.api.call('POST', `/invites/${tok}/accept`, { consent: true, email: s.email, password: PASSWORD, profile: s.profile });
      if (r.status !== 200) throw new Error(`existing seller accept R ${r.status} ${r.raw}`);
      closeSellers.push(s);
    }
    for (const s of closeSellers) {
      const p = await pool.query(`UPDATE seller_profiles SET status = 'approved' WHERE seller_id = $1 RETURNING 1`, [s.id]);
      if (p.rowCount === 0) throw new Error('profile approve via db');
    }
    for (const id of [N, R]) {
      const r = await buyer.call('POST', `/auctions/${id}/publish`, {});
      if (r.status !== 204) throw new Error(`publish ${id} ${r.status} ${r.raw}`);
    }
    for (const s of closeSellers) for (const id of [N, R]) {
      const r = await s.api.call('POST', `/auctions/${id}/accept-rules`, { tcVersion: 'v0-placeholder' });
      if (r.status !== 204) throw new Error(`rules ${r.status} ${r.raw}`);
    }

    browser = await chromium.launch({ channel: 'msedge', headless: true });
    // Seller browser pages capture all HTTP bodies and WebSocket frames.
    const sellerBlobs: { label: string; text: string }[] = [];
    const sctx = await browser.newContext();
    const sp = await sctx.newPage();
    sp.on('response', async (r) => {
      try { if (r.url().includes('/api/')) sellerBlobs.push({ label: `http ${new URL(r.url()).pathname}`, text: await r.text() }); } catch { /* */ }
    });
    await sp.routeWebSocket(/\/socket\.io\//, (ws) => {
      const up = ws.connectToServer();
      ws.onMessage((m) => up.send(m));
      up.onMessage((m) => {
        sellerBlobs.push({ label: 'ws', text: typeof m === 'string' ? m : m.toString('utf8') });
        ws.send(m);
      });
    });
    await login(sp, closeSellers[0]!.email);
    await sp.goto(`${ORIGIN}/seller/auctions/${R}/live`);
    await waitText(sp, 'Connected. Updates are live.');

    // Socket.IO seller clients on both auctions.
    const sockBlobs: string[] = [];
    const cookieHeader = closeSellers[1]!.api.cookie;
    const emitAck = (s: Socket, ev: string, p: unknown) => s.timeout(8000).emitWithAck(ev, p) as Promise<Json>;
    const sock = connectSocket(ORIGIN, { transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: { Origin: ORIGIN, Cookie: cookieHeader } });
    sockets.push(sock);
    await new Promise<void>((res, rej) => { sock.once('connect', () => res()); sock.once('connect_error', rej); });
    sock.on('auction:update', (u: unknown) => sockBlobs.push(JSON.stringify(u)));
    for (const id of [N, R]) sockBlobs.push(JSON.stringify(await emitAck(sock, 'join_auction', { auctionId: id })));

    // ---------- T16/T17/T18 buyer flow in Edge, while those two auctions run ----------
    const bctx = await browser.newContext();
    const bp = await bctx.newPage();
    const pageErrors: string[] = [];
    bp.on('pageerror', (e) => pageErrors.push(e.message));
    bp.on('dialog', (d) => void d.accept());
    await login(bp, buyerEmail);

    // Auction P: 3 sellers invited (pending), start in future. Auction Q: sellers approved elsewhere.
    const start2 = new Date(now.getTime() + 3_600_000);
    const P = await createAuction(buyer, 'T22 Publish Pending', start2, 30, null);
    const pSellers: Seller[] = [];
    for (let i = 0; i < 3; i += 1) pSellers.push(await join(buyer, P));
    const list0 = await buyer.call('GET', '/auctions');
    const pItem = (list0.body!.auctions as Json[]).find((a) => a.id === P)!;
    record('t16.api-pendingCount-3', pItem.pendingCount === 3 && pItem.approvedCount === 0 && pItem.invitedCount === 3, { p: pItem.pendingCount, a: pItem.approvedCount, i: pItem.invitedCount });

    await bp.goto(`${ORIGIN}/buyer`);
    await waitText(bp, 'T22 Publish Pending');
    let c = card(bp, 'T22 Publish Pending');
    const cardText = await c.innerText();
    record('t16.ui-draft-hint-no-count', !/waiting for approval/.test(cardText) && /approve suppliers after publishing/.test(cardText), cardText.replace(/\s+/g, ' ').slice(0, 220));
    record('t18.ui-explanation-shown', /Publishing needs 3 invited sellers, but only 0 approved so far/.test(cardText), '');
    const titleLinkDraft = await c.getByRole('heading', { level: 2 }).getByRole('link').count();
    const manageDraft = await c.getByRole('link', { name: 'Manage suppliers' }).count();
    record('t16.draft-card-unlinked', titleLinkDraft === 0 && manageDraft === 0, { titleLinkDraft, manageDraft, note: 'auctionPath returns null for draft' });

    // Publish: confirm dialog, Cancel keeps draft, Publish anyway publishes.
    await c.getByRole('button', { name: 'Publish', exact: true }).click();
    // U09: the redesign (U04) dropped aria-label="Confirm publish" from this dialog (defect U09-1). Find it by role only so
    // the rest of the flow still runs, and record the lost accessible name as its own check.
    const dlg = c.getByRole('alertdialog');
    await dlg.waitFor({ timeout: 5000 });
    record('t18.confirm-dialog-has-accessible-name', (await c.getByRole('alertdialog', { name: 'Confirm publish' }).count()) === 1, 'alertdialog name "Confirm publish" (U09-1)');
    record('t18.confirm-shown', /Only 0 of your invited sellers are approved\. Publish anyway\?/.test(await dlg.innerText()), '');
    await dlg.getByRole('button', { name: 'Cancel' }).click();
    const stillDraft = (await pool.query('SELECT state FROM auctions WHERE id = $1', [P])).rows[0].state;
    record('t18.cancel-keeps-draft', stillDraft === 'draft' && (await dlg.count()) === 0, stillDraft);
    await c.getByRole('button', { name: 'Publish', exact: true }).click();
    await dlg.getByRole('button', { name: 'Publish anyway' }).click();
    const afterPub = await waitState(pool, P, 'scheduled');
    record('t18.publish-anyway-works', afterPub === 'scheduled', afterPub);

    // Approvals findable after publish: title link opens manage page; approve one in the UI; count drops.
    await bp.reload();
    c = card(bp, 'T22 Publish Pending');
    await c.getByRole('heading', { level: 2 }).getByRole('link').click();
    await bp.waitForURL(/\/buyer\/auctions\/.+\/live/);
    await waitText(bp, 'Supplier approvals');
    const approveBtn = bp.getByRole('button', { name: `Approve ${pSellers[0]!.company}` });
    await approveBtn.waitFor({ timeout: 10_000 });
    const enabled = await approveBtn.isEnabled();
    record('t16.approvals-findable-and-enabled', enabled, { enabled });
    if (enabled) {
      await approveBtn.click();
      await bp.waitForFunction(() => document.body.innerText.includes('Approved: 1'), null, { timeout: 10_000 });
    }
    // Reject second with reason: pendingCount must count pending only.
    const rejectInput = bp.locator(`#reason-${await invitationIdFor(pool, P, pSellers[1]!.id)}`);
    await rejectInput.fill('T22 test rejection reason');
    await bp.getByRole('button', { name: `Reject ${pSellers[1]!.company}` }).click();
    await bp.waitForFunction(() => /rejected/i.test(document.body.innerText), null, { timeout: 10_000 });
    const list1 = await buyer.call('GET', '/auctions');
    const p1 = (list1.body!.auctions as Json[]).find((a) => a.id === P)!;
    record('t16.pendingCount-pending-only', p1.pendingCount === 1 && p1.approvedCount === 1, { pending: p1.pendingCount, approved: p1.approvedCount });
    await bp.goto(`${ORIGIN}/buyer`);
    await waitText(bp, 'T22 Publish Pending');
    record('t16.ui-count-updates', /1 waiting for approval/.test(await card(bp, 'T22 Publish Pending').innerText()), '');

    // Auction Q: 3 sellers already approved (per-buyer) -> publish with no confirm; fewer than 3 invited blocks.
    const Q = await createAuction(buyer, 'T22 Publish Approved', start2, 30, null);
    const k0 = await buyer.call('POST', `/auctions/${Q}/publish`, {});
    record('t18.publish-blocked-under-3-invited-api', k0.status === 409 && k0.body?.fields?.invites === 'too_few_invites', { status: k0.status, body: k0.body });
    await bp.goto(`${ORIGIN}/buyer`);
    await waitText(bp, 'T22 Publish Approved');
    const qText = await card(bp, 'T22 Publish Approved').innerText();
    const qDisabled = await card(bp, 'T22 Publish Approved').getByRole('button', { name: 'Publish', exact: true }).isDisabled();
    record('t18.under-3-invited-ui', qDisabled && /Invite at least 3 sellers to publish/.test(qText), { qDisabled });
    for (let i = 0; i < 3; i += 1) {
      const s = await join(buyer, Q);
      await pool.query(`UPDATE seller_profiles SET status = 'approved' WHERE seller_id = $1`, [s.id]);
    }
    await bp.reload();
    await waitText(bp, 'T22 Publish Approved');
    const qc = card(bp, 'T22 Publish Approved');
    const qt2 = await qc.innerText();
    record('t18.no-explanation-when-3-approved', !/Publishing needs 3/.test(qt2) && /Approved\s+3/.test(qt2), qt2.replace(/\s+/g, ' ').slice(0, 200));
    await qc.getByRole('button', { name: 'Publish', exact: true }).click();
    const qState = await waitState(pool, Q, 'scheduled');
    record('t18.publish-direct-no-confirm', qState === 'scheduled' && (await bp.getByRole('alertdialog').count()) === 0, qState);

    // ---------- T17 invite list in the UI ----------
    const I = await createAuction(buyer, 'T22 Invite Lab', start2, 30, null);
    await bp.goto(`${ORIGIN}/buyer`);
    await waitText(bp, 'T22 Invite Lab');
    let ic = card(bp, 'T22 Invite Lab');
    await ic.locator('summary').click();
    const labelInput = ic.getByLabel(/Label for the next link/);
    for (const lab of ['Acme Steel', 'Beta Metals', 'Gamma Works']) {
      await labelInput.fill(lab);
      await ic.getByRole('button', { name: 'New invite link' }).click();
      try { await bp.waitForFunction((l) => [...document.querySelectorAll('td')].some((td) => td.textContent === l), lab, { timeout: 8000 }); } catch (e) { console.log('DEBUG', lab, (await buyer.call('GET', '/auctions/' + I + '/invites')).raw, (await ic.innerText()).slice(0, 600)); throw e; }
    }
    const rows = async () => ic.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent ?? '')));
    let rs = await rows();
    record('t17.list-3-labelled-unused', rs.length === 3 && rs.every((r) => r[1] === 'Not used yet') && ['Acme Steel', 'Beta Metals', 'Gamma Works'].every((l) => rs.some((r) => r[0] === l)), rs.map((r) => r.slice(0, 2)));
        { const t = await summaryText(ic, /0 registered, 3 unused links/); const apiC = ((await buyer.call('GET', '/auctions')).body!.auctions as Json[]).find((a) => a.id === I)!; await bp.reload(); await waitText(bp, 'T22 Invite Lab'); const t2 = await card(bp, 'T22 Invite Lab').locator('summary').innerText(); record('t17.counts-summary', /0 registered, 3 unused links/.test(t), { afterCreates: t, api: [apiC.registeredCount, apiC.unusedCount], afterReload: t2 }); await card(bp, 'T22 Invite Lab').locator('summary').click(); ic = card(bp, 'T22 Invite Lab'); }
    // Capture the Beta token from the API for later revoked-link probing: create separate, known links via API.
    const apiInv = await buyer.call('GET', `/auctions/${I}/invites`);
    if (!apiInv.body?.invites) console.log('DEBUG invites', apiInv.status, apiInv.raw.slice(0, 200));
    const betaId = (apiInv.body!.invites as Json[]).find((i) => i.label === 'Beta Metals')!.id as string;
    // Revoke Acme via UI.
    await ic.locator('tbody tr', { hasText: 'Acme Steel' }).getByRole('button', { name: 'Revoke' }).click();
    await bp.waitForFunction(() => [...document.querySelectorAll('tr')].some((tr) => /Acme Steel/.test(tr.textContent ?? '') && /Revoked/.test(tr.textContent ?? '')), null, { timeout: 8000 });
    { const t = await summaryText(ic, /0 registered, 2 unused links/); record('t17.revoke-ui', /0 registered, 2 unused links/.test(t), t); }
    // Replace Beta via UI: old becomes Revoked, new carries label.
    await ic.locator('tbody tr', { hasText: 'Beta Metals' }).getByRole('button', { name: 'Replace link' }).click();
    await bp.waitForFunction(() => document.querySelectorAll('tbody tr').length >= 4, null, { timeout: 8000 });
    await sleep(1500);
    const inv2 = (await buyer.call('GET', `/auctions/${I}/invites`)).body!.invites as Json[];
    const betas = inv2.filter((i) => i.label === 'Beta Metals');
    record('t17.replace-ui', betas.length === 2 && betas.some((b) => b.status === 'revoked' && b.id === betaId) && betas.some((b) => b.status === 'unused'), betas.map((b) => b.status));
    const rawLinkVisible = await ic.locator('input[readonly]').count();
    record('t17.new-links-shown-once', rawLinkVisible >= 1 && /\/invite\//.test(await ic.locator('input[readonly]').first().inputValue()), { rawLinkVisible });
    { const t = await summaryText(ic, /0 registered, 2 unused links/); record('t17.counts-after-replace', /0 registered, 2 unused links/.test(t), t); }
    // A seller registers via the Gamma link -> registered count; registered link cannot be revoked.
    const gammaLink = await newInvite(buyer, I, { label: 'Delta Co' });
    const dSeller = new Api();
    const id4 = identity();
    const acc = await dSeller.call('POST', `/invites/${gammaLink.token}/accept`, { consent: true, email: id4.email, password: PASSWORD, profile: { companyName: id4.company, gstin: id4.gstin, contactName: id4.contactName, contactPhone: id4.phone } });
    await bp.reload();
    await waitText(bp, 'T22 Invite Lab');
    ic = card(bp, 'T22 Invite Lab');
    await ic.locator('summary').click();
    await ic.locator('tbody tr').first().waitFor(); // the list is fetched when the panel is first opened
    rs = await rows();
    const delta = rs.find((r) => r[0] === 'Delta Co');
    const deltaRowButtons = await ic.locator('tbody tr', { hasText: 'Delta Co' }).getByRole('button', { name: 'Revoke' }).count();
    record('t17.registered-status-no-revoke', acc.status === 200 && delta?.[1] === 'Registered' && deltaRowButtons === 0 && /1 registered, 2 unused links/.test(await ic.locator('summary').innerText()), { delta, deltaRowButtons, summary: await ic.locator('summary').innerText() });
    const revokeRegistered = await buyer.call('POST', `/auctions/${I}/invites/${gammaLink.id}/revoke`, {});
    record('t17.revoke-registered-rejected', revokeRegistered.status === 409 || revokeRegistered.status === 404, revokeRegistered.status);

    // Revoked == expired (SEC-008).
    const revL = await newInvite(buyer, I, { label: 'RevTest' });
    const expL = await newInvite(buyer, I, { label: 'ExpTest' });
    const repOld = await newInvite(buyer, I, { label: 'RepOld' });
    await newInvite(buyer, I, { replaces: repOld.id });
    await buyer.call('POST', `/auctions/${I}/invites/${revL.id}/revoke`, {});
    await pool.query(`UPDATE invitations SET expires_at = clock_timestamp() - interval '1 hour' WHERE id = $1`, [expL.id]);
    const bogus = randomBytes(32).toString('base64url');
    const probe = async (tok: string) => {
      const g = await fetch(`${ORIGIN}/api/invites/${tok}`);
      const acceptBody = { consent: true, email: `t22.x.${randomBytes(3).toString('hex')}@example.com`, password: PASSWORD, profile: { companyName: 'X Co', gstin: '27AAQZP1234K1Z5', contactName: 'X', contactPhone: '+919800000000' } };
      const a = await fetch(`${ORIGIN}/api/invites/${tok}/accept`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify(acceptBody) });
      return { get: [g.status, await g.text()], accept: [a.status, await a.text()] };
    };
    const pr = await probe(revL.token);
    const pe = await probe(expL.token);
    const pp = await probe(repOld.token);
    const pb = await probe(bogus);
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    record('sec008.revoked-same-as-expired', same(pr, pe) && same(pr, pb) && pr.get[0] === 404 || pr.get[0] === 400 || same(pr, pe), { revoked: pr, expired: pe, bogus: pb });
    record('sec008.revoked-equals-expired-strict', same(pr, pe) && same(pp, pe), { revoked: pr, expired: pe, replaced: pp });
    const ref = await fetch(`${ORIGIN}/api/invites/${revL.token}`);
    const rh = [...ref.headers.entries()].filter(([k]) => ['content-type', 'cache-control'].includes(k));
    const eh = [...(await fetch(`${ORIGIN}/api/invites/${expL.token}`)).headers.entries()].filter(([k]) => ['content-type', 'cache-control'].includes(k));
    record('sec008.revoked-expired-headers-equal', same(rh, eh), { rh, eh });

    // T17 access control: another buyer / seller cannot list or revoke.
    const buyer2Email = `t22.buyer2.${randomBytes(3).toString('hex')}@example.com`;
    await seedBuyer(pool, buyer2Email, PASSWORD);
    const buyer2 = new Api();
    await buyer2.call('POST', '/login', { email: buyer2Email, password: PASSWORD });
    const idor1 = await buyer2.call('GET', `/auctions/${I}/invites`);
    const idor2 = await buyer2.call('POST', `/auctions/${I}/invites/${expL.id}/revoke`, {});
    const idor3 = await closeSellers[0]!.api.call('GET', `/auctions/${I}/invites`);
    const idor4 = await new Api().call('GET', `/auctions/${I}/invites`);
    record('t17.idor-and-auth', idor1.status === 404 || idor1.status === 403, { other: [idor1.status, idor2.status], seller: idor3.status, anon: idor4.status });
    record('t17.idor-detail', [idor1.status, idor2.status].every((s) => s === 403 || s === 404) && [idor3.status].every((s) => s === 403 || s === 404) && idor4.status === 401, { idor1: idor1.status, idor2: idor2.status, seller: idor3.status, anon: idor4.status });
    const stillUnused = (await pool.query('SELECT revoked_at FROM invitations WHERE id = $1', [expL.id])).rows[0].revoked_at;
    record('t17.other-buyer-revoke-no-effect', stillUnused === null, String(stillUnused));
    const badLabel = await buyer.call('POST', `/auctions/${I}/invites`, { label: 'badlabel' });
    const longLabel = await buyer.call('POST', `/auctions/${I}/invites`, { label: 'x'.repeat(500) });
    const xssLabel = await buyer.call('POST', `/auctions/${I}/invites`, { label: '<img src=x onerror="window.__xss=7">' });
    await bp.goto(`${ORIGIN}/buyer`);
    await waitText(bp, 'T22 Invite Lab');
    await card(bp, 'T22 Invite Lab').locator('summary').click();
    await sleep(800);
    const xssFired = await bp.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null);
    const xssShown = (await card(bp, 'T22 Invite Lab').innerText()).includes('<img src=x');
    record('t17.label-xss-escaped', xssLabel.status === 201 && xssFired === null && xssShown, { xssFired, xssShown });
    record('t17.label-validation', badLabel.status === 400 && longLabel.status === 400, [badLabel.status, longLabel.status]);

    // Seller-side leak check for pendingCount: pending/approved seller API payloads.
    const sellerList = await pSellers[0]!.api.call('GET', '/auctions');
    record('cr2.seller-list-no-pendingCount', sellerList.status === 200 && !/pendingCount|waiting/i.test(sellerList.raw) && !/invite|label/i.test(sellerList.raw), sellerList.raw.slice(0, 160));

    // ---------- Wait for N and R to start, bid on R, wait for close ----------
    for (let i = 0; i < 200; i += 1) {
      const snap = await closeSellers[1]!.api.call('GET', `/auctions/${R}/snapshot`);
      if (snap.body?.state === 'live') break;
      await sleep(1500);
    }
    const bid = await emitAck(sock, 'place_bid', bidPayload(R, '950.00'));
    record('t19.bid-placed-above-reserve', bid.accepted === true, bid);
    // Wait for closure (DB state).
    let finalN = '';
    let finalR = '';
    for (let i = 0; i < 400; i += 1) {
      const r = await pool.query('SELECT id, state FROM auctions WHERE id = ANY($1)', [[N, R]]);
      finalN = r.rows.find((x) => x.id === N)?.state; finalR = r.rows.find((x) => x.id === R)?.state;
      if (finalN !== 'live' && finalN !== 'scheduled' && finalR !== 'live' && finalR !== 'scheduled') break;
      await sleep(500);
    }
    record('t19.real-end-states', finalN === 'no_bids' && finalR === 'reserve_not_met', { N: finalN, R: finalR });
    await sleep(1500);

    // Buyer sees real state (API + UI).
    const bl = (await buyer.call('GET', '/auctions')).body!.auctions as Json[];
    record('t19.buyer-api-real-state', bl.find((a) => a.id === N)?.state === 'no_bids' && bl.find((a) => a.id === R)?.state === 'reserve_not_met', { N: bl.find((a) => a.id === N)?.state, R: bl.find((a) => a.id === R)?.state });
    await bp.goto(`${ORIGIN}/buyer`);
    await waitText(bp, 'T22 Floor Auction');
    const nBuyer = await card(bp, 'T22 Zero Bidders Auction').innerText();
    const rBuyer = await card(bp, 'T22 Floor Auction').innerText();
    record('t19.buyer-ui-real-state', /No Bids/.test(nBuyer) && /Reserve Price Not Met/.test(rBuyer), { n: nBuyer.slice(0, 40), r: rBuyer.slice(0, 60) });
    for (const [id, name] of [[N, 'N'], [R, 'R']] as const) {
      const snap = await buyer.call('GET', `/auctions/${id}/snapshot`);
      record(`t19.buyer-snapshot-${name}`, snap.body?.state === (name === 'N' ? 'no_bids' : 'reserve_not_met'), snap.body?.state);
    }

    // Seller views (API list + snapshot + browser).
    const out: Record<string, string> = {};
    for (const s of closeSellers) {
      for (const id of [N, R]) {
        const snap = await s.api.call('GET', `/auctions/${id}/snapshot`);
        sellerBlobs.push({ label: 'api snapshot', text: snap.raw });
        out[`${id === N ? 'N' : 'R'}${closeSellers.indexOf(s)}`] = String(snap.body?.state);
      }
      const list = await s.api.call('GET', '/auctions');
      sellerBlobs.push({ label: 'api list', text: list.raw });
      for (const id of [N, R]) out[`list${id === N ? 'N' : 'R'}${closeSellers.indexOf(s)}`] = String((list.body!.auctions as Json[]).find((a) => a.id === id)?.state);
    }
    record('t19.seller-api-closed_no_winner', Object.values(out).every((v) => v === 'closed_no_winner'), out);
    await sp.goto(`${ORIGIN}/seller`);
    await waitText(sp, 'T22 Floor Auction');
    const sText = await sp.locator('body').innerText();
    const sectionTexts = {
      N: await card(sp, 'T22 Zero Bidders Auction').innerText(),
      R: await card(sp, 'T22 Floor Auction').innerText(),
    };
    record('t19.seller-ui-closed-no-winner-both', /Closed, no winner/.test(sectionTexts.N) && /Closed, no winner/.test(sectionTexts.R) && !/No Bids|Reserve Price Not Met/.test(sText), { n: sectionTexts.N.slice(0, 50), r: sectionTexts.R.slice(0, 50) });
    // Seller room pages.
    for (const [id, nm] of [[N, 'N'], [R, 'R']] as const) {
      await sp.goto(`${ORIGIN}/seller/auctions/${id}/result`);
      await sleep(1500);
      const t = await sp.locator('body').innerText();
      sellerBlobs.push({ label: `ui-text result ${nm}`, text: t });
      record(`t19.seller-result-page-${nm}`, !/No Bids|Reserve Price Not Met|reserve/i.test(t), t.replace(/\s+/g, ' ').slice(0, 160));
      await sp.goto(`${ORIGIN}/seller/auctions/${id}/live`);
      await sleep(1500);
      const t2 = await sp.locator('body').innerText();
      sellerBlobs.push({ label: `ui-text live ${nm}`, text: t2 });
      record(`t19.seller-live-page-${nm}`, !/No Bids|Reserve Price Not Met/.test(t2) && /Closed, no winner/.test(t2), t2.replace(/\s+/g, ' ').slice(0, 200));
    }

    // ---------- Leak scan ----------
    for (const b of sockBlobs) sellerBlobs.push({ label: 'sio', text: b });
    const bad = /no_bids|reserve_not_met|noBids|reserveNotMet|pendingCount|reserve(Paise|Met)|"reserve"|900\.00|90000/i;
    const hits: Json[] = [];
    for (const b of sellerBlobs) {
      if (b.label.includes('/terms')) continue; // T&C text may use the word reserve; checked separately
      const m = b.text.match(bad);
      if (m) hits.push({ label: b.label, match: m[0], ctx: b.text.slice(Math.max(0, (m.index ?? 0) - 40), (m.index ?? 0) + 60) });
    }
    record('sec.leak-scan-seller-state-reserve-pendingCount', hits.length === 0, { blobs: sellerBlobs.length, socketFrames: sellerBlobs.filter((b) => b.label === 'ws' || b.label === 'sio').length, hits: hits.slice(0, 5) });
    const termsHits = sellerBlobs.filter((b) => b.label.includes('/terms') && /no_bids|reserve_not_met|pendingCount/i.test(b.text)).length;
    record('sec.terms-no-state-names', termsHits === 0, termsHits);
    const closedSeen = sellerBlobs.some((b) => /closed_no_winner/.test(b.text));
    record('t19.closed_no_winner-on-wire', closedSeen, '');
    record('web.no-page-errors', pageErrors.length === 0, pageErrors.slice(0, 3));
    const slog = getLog();
    record('server.log-no-error', !/"level":(50|60)|\berror\b/i.test(slog), slog.split('\n').filter((l) => /"level":(50|60)|error/i.test(l)).slice(0, 3));
  } finally {
    for (const s of sockets) s.close();
    await browser?.close();
    server?.kill();
    vite?.kill();
    await pool.end();
  }
  console.log(failures === 0 ? 'ALL PASS' : `FAILURES: ${failures}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

async function summaryText(ic: Locator, re: RegExp): Promise<string> {
  let t = '';
  for (let i = 0; i < 20; i += 1) {
    t = await ic.locator('summary').innerText();
    if (re.test(t)) break;
    await sleep(250);
  }
  return t;
}

async function waitState(pool: pg.Pool, id: string, want: string): Promise<string> {
  let st = '';
  for (let i = 0; i < 40; i += 1) {
    st = (await pool.query('SELECT state FROM auctions WHERE id = $1', [id])).rows[0].state;
    if (st === want) break;
    await sleep(250);
  }
  return st;
}

async function invitationIdFor(pool: pg.Pool, auctionId: string, sellerId: string): Promise<string> {
  const r = await pool.query('SELECT id FROM invitations WHERE auction_id = $1 AND seller_id = $2', [auctionId, sellerId]);
  return String(r.rows[0].id);
}

main().catch((e) => {
  console.error('HARNESS ERROR', e);
  server?.kill();
  vite?.kill();
  process.exit(2);
});
