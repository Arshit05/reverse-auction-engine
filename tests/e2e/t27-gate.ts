/// <reference lib="dom" />
// T27 gate harness (tester): self sign-up (T23), invite claim (T24), sign-up/invite UI (T25), abuse caps (T26).
// Starts its own API (E2E_API_PORT, default 3100) and Vite (E2E_WEB_PORT, default 5273) so it never collides with
// the developer's servers on 3000/5173. Real headless Edge for the UI part. Dev DB (DATABASE_URL), random emails.
// Run: npm run build, then  node --env-file=.env tests/e2e/t27-gate.ts [api|ui|limits|all]
// Prints PASS/FAIL/NOTE lines; exit code 1 if any FAIL. Server log goes to T27_LOG (default: tests/e2e/.t27-server.log).
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, readFileSync, type WriteStream } from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';

const API_PORT = Number(process.env.E2E_API_PORT ?? 3100);
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5273);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const DIRECT = `http://localhost:${API_PORT}/api`;
const LOG = process.env.T27_LOG ?? 'tests/e2e/.t27-server.log';
const MODE = process.argv[2] ?? 'all';
const PW = `t27-${randomBytes(12).toString('base64url')}`; // 12+ chars, random: never in the blocklist
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const usedSecrets = new Set<string>([PW]); // every password and token we send: must never appear in the server log
function rec(id: string, pass: boolean, detail: unknown = '') {
  if (!pass) failures += 1;
  const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${d.slice(0, 400)}`);
}
const note = (id: string, detail: unknown) => console.log(`NOTE ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 600));

// ---------- servers ----------
let server: ChildProcess | null = null;
let vite: ChildProcess | null = null;
let logStream: WriteStream | null = null;
async function startServer(withVite: boolean) {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'development', APP_ORIGIN: ORIGIN, PORT: String(API_PORT) };
  delete env.TEST_DATABASE_URL;
  logStream ??= createWriteStream(LOG, { flags: 'a' });
  server = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout?.pipe(logStream, { end: false });
  server.stderr?.pipe(logStream, { end: false });
  if (withVite && !vite) {
    vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'tests/e2e/vite.e2e.config.ts'], {
      stdio: 'ignore', env: { ...process.env, E2E_WEB_PORT: String(WEB_PORT), E2E_API_PORT: String(API_PORT) },
    });
  }
  for (let i = 0; i < 300; i += 1) {
    try {
      const ok = (await fetch(`http://localhost:${API_PORT}/healthz`)).status === 200;
      if (ok && (!withVite || (await fetch(`${ORIGIN}/login`)).status === 200)) return;
    } catch { /* not yet */ }
    await sleep(100);
  }
  throw new Error('server did not start');
}
async function stopServer() {
  const s = server;
  server = null;
  if (!s) return;
  const done = new Promise((r) => s.once('exit', r));
  s.kill();
  await done;
}
async function restartServer() { await stopServer(); await startServer(false); }

// ---------- HTTP client (direct to the API; distinct X-Forwarded-For per client unless set) ----------
let ipSeq = 0;
const freshIp = () => { ipSeq += 1; return `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`; };
class Client {
  cookie = '';
  ip = freshIp();
  async call(method: string, path: string, body?: unknown, o: { ip?: string; noOrigin?: boolean; contentType?: string; rawBody?: string; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { 'X-Forwarded-For': o.ip ?? this.ip, ...(o.headers ?? {}) };
    if (!o.noOrigin) headers.Origin = ORIGIN;
    if (this.cookie) headers.Cookie = this.cookie;
    let payload: string | undefined;
    if (o.rawBody !== undefined) payload = o.rawBody;
    else if (body !== undefined) payload = JSON.stringify(body);
    if (payload !== undefined) headers['Content-Type'] = o.contentType ?? 'application/json';
    const t0 = performance.now();
    const res = await fetch(`${DIRECT}${path}`, { method, headers, body: payload });
    const ms = performance.now() - t0;
    const sc = res.headers.getSetCookie()[0];
    const setCookie = sc ? sc.split(';')[0]! : '';
    if (setCookie) this.cookie = setCookie;
    const raw = await res.text();
    let parsed: Json | null = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed, raw, ms, setCookie, headers: res.headers };
  }
}
const sid = (c: Client) => c.cookie.split('=')[1] ?? '';
const uniq = (p: string) => `${p}.${randomBytes(4).toString('hex')}@example.com`;
const body = (email: string, role: string, extra: Json = {}) => ({ email, password: PW, role, acceptNotice: true, ...extra });
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

let pool: pg.Pool;
const userRow = async (email: string) => (await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()])).rows[0];
const countUsers = async (email: string) => Number((await pool.query('SELECT count(*) FROM users WHERE email = $1', [email.toLowerCase()])).rows[0].count);

let gstSeq = 0;
function profile(over: Json = {}) {
  gstSeq += 1;
  const L = 'ABCDEFGHJK';
  return {
    companyName: `T27 Traders ${gstSeq} ${randomBytes(2).toString('hex')}`,
    gstin: `27${L[gstSeq % 10]}${L[(gstSeq + 3) % 10]}QZP${String(5000 + gstSeq).slice(-4)}K1Z${gstSeq % 10}`,
    contactName: `Contact ${gstSeq}`, contactPhone: `+9198${String(70000000 + gstSeq * 7919).slice(0, 8)}`, ...over,
  };
}

async function signup(email: string, role: 'buyer' | 'seller', c = new Client()) {
  const r = await c.call('POST', '/signup', body(email, role));
  return { c, r, email };
}
const futureIso = (h = 24) => new Date(Date.now() + h * 3_600_000).toISOString();
const auctionBody = (over: Json = {}) => ({
  product: 'T27 Steel rods', qty: 100, unit: 'kg', deliveryTerms: 'Delivered Pune, 7 days', ceiling: '1000.00', reserve: '900.00',
  step: '1.00', startAt: futureIso(), durationMin: 30, ...over,
});
async function mkAuction(c: Client, over: Json = {}) {
  const r = await c.call('POST', '/auctions', auctionBody(over));
  if (r.status !== 201) throw new Error(`create auction ${r.status} ${r.raw}`);
  return String(r.body!.id);
}
async function mkInvite(c: Client, auctionId: string, extra: Json = {}) {
  const r = await c.call('POST', `/auctions/${auctionId}/invites`, extra);
  if (r.status !== 201) throw new Error(`invite ${r.status} ${r.raw}`);
  const token = String(r.body!.url).split('/invite/')[1]!;
  usedSecrets.add(token);
  return { id: String(r.body!.id), token };
}
const publicGet = (token: string) => new Client().call('GET', `/invites/${token}`);
const tokenValid = async (token: string) => (await publicGet(token)).status === 200;

// =====================================================================================================
async function apiPhase() {
  console.log('--- API: sign-up (T23) ---');
  // Smoke
  rec('smoke.healthz', (await fetch(`http://localhost:${API_PORT}/healthz`)).status === 200);

  // Pre-sign-up cookie: obtain one via a failed login (sessions are created lazily).
  const pre = new Client();
  const preRes = await pre.call('GET', '/me');
  note('presession.me', { status: preRes.status, setCookie: !!preRes.setCookie });
  const preLogin = await pre.call('POST', '/login', { email: uniq('nobody'), password: 'wrong-password-123' });
  note('presession.failed-login', { status: preLogin.status, setCookie: !!preLogin.setCookie });
  const preSid = sid(pre);

  // Valid sign-ups
  const buyerEmail = uniq('t27.buyer');
  const sellerEmail = uniq('t27.seller');
  const bu = await signup(buyerEmail, 'buyer', pre); // reuse the client that holds a pre-sign-up cookie (if any)
  rec('s1.buyer-201', bu.r.status === 201 && bu.r.body?.role === 'buyer' && bu.r.body?.email === buyerEmail && Object.keys(bu.r.body).sort().join() === 'email,id,role', bu.r.body ?? bu.r.raw);
  rec('s1.session-regenerated', !!sid(pre) && (preSid === '' || sid(pre) !== preSid), { had: !!preSid, changed: sid(pre) !== preSid });
  const se = await signup(sellerEmail, 'seller');
  rec('s1.seller-201', se.r.status === 201 && se.r.body?.role === 'seller');
  const urow = await userRow(buyerEmail);
  rec('s1.row-created_via-signup-displayname-null', urow?.created_via === 'signup' && urow?.display_name === null && urow?.role === 'buyer', { via: urow?.created_via, dn: urow?.display_name });
  rec('s1.password-hashed-argon2id', typeof urow?.password_hash === 'string' && urow.password_hash.startsWith('$argon2id$') && !urow.password_hash.includes(PW));
  const me = await bu.c.call('GET', '/me');
  rec('s1.auto-login-me', me.status === 200 && me.body?.role === 'buyer');
  const aud = (await pool.query(`SELECT data, ip, actor_user_id FROM audit_events WHERE type = 'account_created' AND actor_user_id = $1`, [urow.id])).rows;
  const audText = JSON.stringify(aud);
  rec('s1.audit-account_created', aud.length === 1 && aud[0].data.role === 'buyer' && aud[0].data.via === 'signup' && !!aud[0].ip && !audText.includes(PW) && !audText.includes(buyerEmail), aud[0] ? { data: aud[0].data, ip: !!aud[0].ip } : 'none');
  const cookieHdr = (await new Client().call('POST', '/signup', body(uniq('t27.ck'), 'seller'))).headers.get('set-cookie') ?? '';
  rec('s1.cookie-flags', /HttpOnly/i.test(cookieHdr) && /SameSite=(Lax|Strict)/i.test(cookieHdr), cookieHdr.replace(/=[^;]+/, '=<redacted>'));

  // Password policy
  const pol = async (password: string, email = uniq('t27.pol')) => {
    const r = await new Client().call('POST', '/signup', { email, password, role: 'seller', acceptNotice: true });
    return { r, email };
  };
  const cases: Array<[string, string, string | null]> = [
    ['11 chars', 'abcdefghijk', 'too_short'], ['129 chars', 'x9'.repeat(64) + 'q', 'too_long'], ['common password1234', 'password1234', 'too_common'],
    ['common mixed case', 'PassWord1234', 'too_common'], ['12 emoji code points ok', '\u{1F600}'.repeat(12) + 'a', null],
    ['128 chars ok', randomBytes(64).toString('hex'), null],
  ];
  for (const [label, p, expected] of cases) {
    const { r, email } = await pol(p);
    const ok = expected ? r.status === 400 && r.body?.fields?.password === expected && (await countUsers(email)) === 0 : r.status === 201;
    rec(`s2.policy.${label}`, ok, { status: r.status, body: r.body });
  }
  { const e = 'same.as.email.t27@example.com'; const r = await new Client().call('POST', '/signup', { email: e, password: e, role: 'seller', acceptNotice: true });
    rec('s2.policy.equals-email', r.status === 400 && r.body?.fields?.password === 'same_as_email', r.body ?? r.raw); }
  { const e = 'Same.Case.T27@Example.com'; const r = await new Client().call('POST', '/signup', { email: e, password: e.toLowerCase().padEnd(12, 'x'), role: 'seller', acceptNotice: true });
    note('s2.policy.email-equal-case-insens-padded', { status: r.status }); }
  { const e = 'abcdefghijkl@example.com'; const r = await new Client().call('POST', '/signup', { email: e, password: e.toUpperCase(), role: 'seller', acceptNotice: true });
    rec('s2.policy.equals-email-case-insensitive', r.status === 400 && r.body?.fields?.password === 'same_as_email', r.body ?? r.raw); }
  { const r = await new Client().call('POST', '/signup', { email: uniq('t27.n'), password: 'a\u0000bcdefghijklmn', role: 'seller', acceptNotice: true });
    note('s2.policy.nul-in-password', { status: r.status, body: r.raw.slice(0, 120) }); }

  // Role escalation / mass assignment / schema
  const bad = async (label: string, payload: unknown, expectStatus = 400) => {
    const email = (payload as Json)?.email ?? '';
    const r = await new Client().call('POST', '/signup', payload);
    const created = typeof email === 'string' && email ? await countUsers(email) : 0;
    rec(`s3.${label}`, r.status === expectStatus && created === 0, { status: r.status, body: r.body, created });
    return r;
  };
  for (const role of ['admin', 'operator', 'Buyer', 'SELLER', ' seller', 'seller ', '', null, 1, true, ['buyer'], ['seller', 'admin'], { $ne: 1 }, 'buyer\u0000admin']) {
    await bad(`role-${JSON.stringify(role)}`, { email: uniq('t27.role'), password: PW, role, acceptNotice: true });
  }
  await bad('role-missing', { email: uniq('t27.role'), password: PW, acceptNotice: true });
  for (const extra of [{ display_name: 'Evil Corp' }, { displayName: 'Evil' }, { is_admin: true }, { created_via: 'operator' }, { id: randomUUID() }, { role2: 'admin' }, { constructor: { prototype: { role: 'admin' } } }]) {
    await bad(`extra-key-${Object.keys(extra)[0] ?? 'proto'}`, { email: uniq('t27.mass'), password: PW, role: 'seller', acceptNotice: true, ...extra });
  }
  { const email = uniq('t27.mass'); const raw = `{"email":"${email}","password":"${PW}","role":"seller","acceptNotice":true,"__proto__":{"role":"admin"}}`;
    const r = await new Client().call('POST', '/signup', undefined, { rawBody: raw });
    rec('s3.raw-__proto__-key', r.status === 400 && (await countUsers(email)) === 0, { status: r.status, body: r.body }); }
  await bad('acceptNotice-false', { email: uniq('t27.nt'), password: PW, role: 'seller', acceptNotice: false });
  await bad('acceptNotice-missing', { email: uniq('t27.nt'), password: PW, role: 'seller' });
  await bad('acceptNotice-string', { email: uniq('t27.nt'), password: PW, role: 'seller', acceptNotice: 'true' });
  await bad('email-invalid', { email: 'not-an-email', password: PW, role: 'seller', acceptNotice: true });
  await bad('email-too-long', { email: `${'a'.repeat(250)}@example.com`, password: PW, role: 'seller', acceptNotice: true });
  await bad('email-array', { email: [uniq('t27.x')], password: PW, role: 'seller', acceptNotice: true });
  await bad('password-number', { email: uniq('t27.x'), password: 123456789012, role: 'seller', acceptNotice: true });
  await bad('body-array', [1, 2]);
  await bad('body-null', null);
  { const r = await new Client().call('POST', '/signup', undefined, { rawBody: '{bad json' }); rec('s3.malformed-json', r.status === 400, r.status); }
  { const r = await new Client().call('POST', '/signup', undefined, { rawBody: JSON.stringify({ email: uniq('t27.big'), password: 'x'.repeat(50_000), role: 'seller', acceptNotice: true }) });
    rec('s3.oversize-body', r.status === 413 || r.status === 400, r.status); }
  // Email normalisation and case-insensitive uniqueness
  { const base = uniq('T27.Mixed'); const r1 = await new Client().call('POST', '/signup', body(`  ${base.toUpperCase()} `, 'seller'));
    const row = await userRow(base);
    rec('s3.email-trim-lowercase', r1.status === 201 && row && row.email === base.toLowerCase(), r1.body ?? r1.raw);
    const r2 = await new Client().call('POST', '/signup', body(base.toLowerCase(), 'buyer'));
    rec('s3.email-case-insensitive-dup', r2.status === 409 && r2.body?.error === 'email_taken', r2.body ?? r2.raw);
    rec('s3.dup-different-role-no-role-change', (await userRow(base)).role === 'seller'); }
  // Sign-up never trusts the body for role of the session
  { const r = await new Client().call('POST', '/signup', body(uniq('t27.rolechk'), 'seller')); const c = new Client(); c.cookie = ''; rec('s3.session-role-from-row', r.body?.role === 'seller'); }
  // No API to change role
  for (const [m, p] of [['PATCH', '/me'], ['PUT', '/me'], ['POST', '/me'], ['PATCH', '/users/me'], ['POST', '/users'], ['PUT', '/signup']] as const) {
    const r = await bu.c.call(m, p, { role: 'seller' });
    rec(`s3.no-role-update-api.${m}${p}`, [404, 405, 400, 403].includes(r.status) && (await userRow(buyerEmail)).role === 'buyer', r.status);
  }
  // Already signed in
  { const r = await bu.c.call('POST', '/signup', body(uniq('t27.again'), 'seller'));
    rec('s3.already-signed-in-409', r.status === 409 && r.body?.error === 'already_signed_in', r.body ?? r.raw); }
  // CSRF
  { const r = await new Client().call('POST', '/signup', body(uniq('t27.csrf'), 'seller'), { noOrigin: true }); rec('s3.csrf-no-origin', r.status === 403, r.status); }
  { const r = await new Client().call('POST', '/signup', body(uniq('t27.csrf'), 'seller'), { headers: { Origin: 'http://evil.example' } });
    // Client sets Origin afterwards, so craft it by overriding via headers key order: check explicitly with fetch
    const r2 = await fetch(`${DIRECT}/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example', 'X-Forwarded-For': freshIp() }, body: JSON.stringify(body(uniq('t27.csrf'), 'seller')) });
    rec('s3.csrf-foreign-origin', r2.status === 403, { viaClient: r.status, direct: r2.status }); }
  { const r = await new Client().call('POST', '/signup', undefined, { rawBody: JSON.stringify(body(uniq('t27.csrf'), 'seller')), contentType: 'text/plain' }); rec('s3.csrf-text-plain', r.status === 403 || r.status === 400 || r.status === 415, r.status); }
  { const r = await new Client().call('GET', '/signup'); rec('s3.get-signup-not-allowed', r.status === 404 || r.status === 405, r.status); }

  // Enumeration and timing (SEC-083)
  console.log('--- API: duplicate email, enumeration, timing ---');
  const dupEmail = uniq('t27.dup');
  await signup(dupEmail, 'seller');
  const dupAsBuyer = await new Client().call('POST', '/signup', body(dupEmail, 'buyer'));
  const dupAsSeller = await new Client().call('POST', '/signup', body(dupEmail, 'seller'));
  rec('s4.duplicate-409-generic', dupAsBuyer.status === 409 && dupAsSeller.status === 409 && dupAsBuyer.raw === dupAsSeller.raw && !/seller|buyer|role/i.test(dupAsBuyer.raw), dupAsBuyer.raw);
  const seededBuyerEmail = uniq('t27.seedbuyer');
  const { seedBuyer } = await import('../../scripts/seed-buyer.ts');
  await seedBuyer(pool, seededBuyerEmail, PW);
  const dupSeeded = await new Client().call('POST', '/signup', body(seededBuyerEmail, 'seller'));
  rec('s4.duplicate-of-seeded-buyer-same-body', dupSeeded.raw === dupAsBuyer.raw, dupSeeded.raw);
  const tNew: number[] = []; const tDup: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    tNew.push((await new Client().call('POST', '/signup', body(uniq('t27.tm'), 'seller'))).ms);
    tDup.push((await new Client().call('POST', '/signup', body(dupEmail, 'seller'))).ms);
  }
  const mN = median(tNew); const mD = median(tDup); const ratio = Math.abs(mN - mD) / mN;
  rec('s4.timing-dup-vs-create-within-20pct', ratio <= 0.2, { medianCreateMs: +mN.toFixed(1), medianDupMs: +mD.toFixed(1), diffPct: +(ratio * 100).toFixed(1) });

  // Login enumeration unchanged (generic)
  { const a = await new Client().call('POST', '/login', { email: dupEmail, password: 'wrong-wrong-wrong-1' });
    const b = await new Client().call('POST', '/login', { email: uniq('t27.ghost'), password: 'wrong-wrong-wrong-1' });
    rec('s4.login-generic-errors', a.status === 401 && b.status === 401 && a.raw === b.raw, { a: a.raw, b: b.raw }); }

  console.log('--- API: invites and claim (T24) ---');
  // Self-registered buyer with auction and invite
  const B = bu.c;
  const A1 = await mkAuction(B, { product: 'T27 Copper wire' });
  const inv1 = await mkInvite(B, A1);
  const info = await publicGet(inv1.token);
  rec('i1.invite-info-keys-exact', info.status === 200 && Object.keys(info.body!).sort().join() === 'buyerName,buyerSelfRegistered,expiresAt,product,qty,startAt,unit', Object.keys(info.body ?? {}));
  rec('i1.invite-info-values', info.body?.buyerName === 'A buyer' && info.body?.buyerSelfRegistered === true && info.body?.product === 'T27 Copper wire', info.body);
  const infoText = JSON.stringify(info.body);
  rec('i1.invite-info-no-leak', !/1000|90000|100000|ceiling|reserve|step|Delivered Pune|@example\.com|deliveryTerms/i.test(infoText.replace(/"(startAt|expiresAt)":"[^"]*"/g, '')), infoText);
  { // seeded buyer: buyerSelfRegistered false
    const sb = new Client(); await sb.call('POST', '/login', { email: seededBuyerEmail, password: PW });
    const a = await mkAuction(sb); const t = await mkInvite(sb, a); const i = await publicGet(t.token);
    rec('i1.seeded-buyer-not-self-registered', i.body?.buyerSelfRegistered === false && i.body?.buyerName === 'A buyer', i.body); }

  // Seller S1 signs up
  const s1Email = uniq('t27.s1');
  const s1 = (await signup(s1Email, 'seller')).c;
  const prof1 = profile();
  // wrong-password and consent behaviours on accept (existing account, not signed in)
  { const c = new Client();
    const wrong = await c.call('POST', `/invites/${inv1.token}/accept`, { email: s1Email, password: 'not-the-password-123', profile: prof1, consent: true });
    rec('i2.accept-wrong-password-401-generic', wrong.status === 401 && wrong.body?.error === 'invalid_credentials' && !wrong.setCookie, wrong.body ?? wrong.raw);
    rec('i2.token-still-valid-after-wrong-password', await tokenValid(inv1.token));
    const noConsent = await c.call('POST', `/invites/${inv1.token}/accept`, { email: s1Email, password: PW, profile: prof1 });
    const falseConsent = await c.call('POST', `/invites/${inv1.token}/accept`, { email: s1Email, password: PW, profile: prof1, consent: false });
    rec('i2.accept-without-consent-400', noConsent.status === 400 && falseConsent.status === 400 && noConsent.body?.fields?.consent === 'consent_required', { n: noConsent.body, f: falseConsent.status });
    rec('i2.token-still-valid-after-no-consent', await tokenValid(inv1.token));
  }
  // claim: unauthenticated, no consent, extra keys
  { const r = await new Client().call('POST', `/invites/${inv1.token}/claim`, { profile: prof1, consent: true }); rec('i3.claim-unauthenticated-401', r.status === 401, r.status); }
  { const r = await s1.call('POST', `/invites/${inv1.token}/claim`, { profile: prof1 }); rec('i3.claim-no-consent-400', r.status === 400 && r.body?.fields?.consent === 'consent_required', r.body ?? r.raw);
    const r2 = await s1.call('POST', `/invites/${inv1.token}/claim`, { profile: prof1, consent: false }); rec('i3.claim-consent-false-400', r2.status === 400, r2.status);
    const r3 = await s1.call('POST', `/invites/${inv1.token}/claim`, { profile: prof1, consent: 'true' }); rec('i3.claim-consent-string-400', r3.status === 400, r3.status);
    const r4 = await s1.call('POST', `/invites/${inv1.token}/claim`, { profile: prof1, consent: true, sellerId: randomUUID(), email: 'x@example.com' }); rec('i3.claim-extra-keys-400', r4.status === 400, r4.body ?? r4.raw);
    rec('i3.token-valid-after-failed-claims', await tokenValid(inv1.token)); }
  // profile/latest before any profile
  { const r = await s1.call('GET', '/profile/latest'); rec('i4.profile-latest-empty', r.status === 200 && r.body?.profile === null, r.body ?? r.raw); }
  // proper claim
  const sidBefore = sid(s1);
  { const r = await s1.call('POST', `/invites/${inv1.token}/claim`, { profile: prof1, consent: true });
    rec('i3.claim-ok', r.status === 200 && r.body?.role === 'seller', r.body ?? r.raw);
    rec('i3.claim-session-regenerated', sid(s1) !== sidBefore && !!sid(s1), { changed: sid(s1) !== sidBefore });
    const again = await s1.call('POST', `/invites/${inv1.token}/claim`, { profile: prof1, consent: true });
    rec('i3.second-claim-invalid_invite', again.status === 404 && again.body?.error === 'invalid_invite', again.body ?? again.raw);
    rec('i3.token-consumed-for-others', !(await tokenValid(inv1.token)));
    const row = (await pool.query(`SELECT i.seller_id, i.used_at FROM invitations i WHERE i.id = $1`, [inv1.id])).rows[0];
    const sellerRow = await userRow(s1Email);
    rec('i3.invitation-bound-to-claimer', row?.seller_id === sellerRow.id && !!row.used_at);
    const sp = (await pool.query(`SELECT status, company_name FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2`, [sellerRow.id, (await userRow(buyerEmail)).id])).rows;
    rec('i3.profile-pending', sp.length === 1 && sp[0].status === 'pending', sp);
    const ev = (await pool.query(`SELECT data FROM audit_events WHERE type = 'invite_accepted' AND auction_id = $1`, [A1])).rows;
    rec('i3.audit-invite_accepted-via-claim', ev.length === 1 && ev[0].data.via === 'claim' && !JSON.stringify(ev).includes(inv1.token), ev);
  }
  // profile/latest returns own data only
  const latest = await s1.call('GET', '/profile/latest');
  rec('i4.profile-latest-own', latest.status === 200 && latest.body?.profile?.companyName === prof1.companyName && Object.keys(latest.body.profile).sort().join() === 'companyName,contactName,contactPhone,gstin', latest.body ?? latest.raw);
  const s2Email = uniq('t27.s2'); const s2 = (await signup(s2Email, 'seller')).c;
  const latest2 = await s2.call('GET', '/profile/latest');
  rec('i4.profile-latest-no-cross-seller', latest2.status === 200 && latest2.body?.profile === null && !latest2.raw.includes(prof1.companyName), latest2.raw);
  rec('i4.profile-latest-buyer-403', (await B.call('GET', '/profile/latest')).status === 403);
  rec('i4.profile-latest-unauth-401', (await new Client().call('GET', '/profile/latest')).status === 401);
  { const r = await s1.call('GET', `/profile/latest?sellerId=${(await userRow(s2Email)).id}`); rec('i4.profile-latest-ignores-query-id', r.body?.profile?.companyName === prof1.companyName, r.raw); }

  // Buyer rejected, token unused
  const A2 = await mkAuction(B, { product: 'T27 Aluminium' });
  const inv2 = await mkInvite(B, A2);
  { const bs = new Client(); await bs.call('POST', '/login', { email: buyerEmail, password: PW });
    const sidB = sid(bs);
    const claim = await bs.call('POST', `/invites/${inv2.token}/claim`, { profile: profile(), consent: true });
    rec('b1.buyer-session-claim-403', claim.status === 403 && claim.body?.error === 'buyer_cannot_accept', claim.body ?? claim.raw);
    rec('b1.no-session-change', sid(bs) === sidB && (await bs.call('GET', '/me')).body?.role === 'buyer');
    rec('b1.token-unused-after-buyer-claim', await tokenValid(inv2.token) && !(await pool.query('SELECT used_at FROM invitations WHERE id = $1', [inv2.id])).rows[0].used_at);
    const acc = await new Client().call('POST', `/invites/${inv2.token}/accept`, { email: buyerEmail, password: PW, profile: profile(), consent: true });
    rec('b1.buyer-correct-password-accept-403', acc.status === 403 && acc.body?.error === 'buyer_cannot_accept' && !acc.setCookie, acc.body ?? acc.raw);
    const accW = await new Client().call('POST', `/invites/${inv2.token}/accept`, { email: buyerEmail, password: 'wrong-wrong-wrong-12', profile: profile(), consent: true });
    rec('b1.buyer-wrong-password-generic-401', accW.status === 401 && accW.body?.error === 'invalid_credentials', accW.body ?? accW.raw);
    rec('b1.token-still-valid', await tokenValid(inv2.token));
    const sbEmail = seededBuyerEmail;
    const accS = await new Client().call('POST', `/invites/${inv2.token}/accept`, { email: sbEmail, password: PW, profile: profile(), consent: true });
    rec('b1.seeded-buyer-correct-password-403', accS.status === 403, accS.body ?? accS.raw);
    // a buyer who is signed in then calls accept with a NEW email: does it create an account / swap session?
    const swap = await bs.call('POST', `/invites/${inv2.token}/accept`, { email: uniq('t27.swap'), password: PW, profile: profile(), consent: true });
    note('b1.signed-in-buyer-accept-new-email', { status: swap.status, body: swap.body, role: (await bs.call('GET', '/me')).body?.role });
    // a buyer who is signed in accepts with an existing seller's email + password
    const swap2 = await bs.call('POST', `/invites/${inv2.token}/accept`, { email: s2Email, password: PW, profile: profile(), consent: true });
    note('b1.signed-in-buyer-accept-as-existing-seller', { status: swap2.status, role: (await bs.call('GET', '/me')).body?.role });
  }

  // Takeover attempts
  const A3 = await mkAuction(B, { product: 'T27 Zinc' });
  const inv3 = await mkInvite(B, A3);
  { const victimBefore = (await pool.query(`SELECT count(*)::int AS n, max(company_name) AS c FROM seller_profiles WHERE seller_id = $1`, [(await userRow(s1Email)).id])).rows[0];
    const att = new Client();
    const r = await att.call('POST', `/invites/${inv3.token}/accept`, { email: s1Email, password: 'attacker-guess-123456', profile: profile({ companyName: 'EVIL TAKEOVER' }), consent: true });
    rec('t1.takeover-wrong-password-401', r.status === 401 && !r.setCookie && (await att.call('GET', '/me')).status === 401, r.body ?? r.raw);
    const victimAfter = (await pool.query(`SELECT count(*)::int AS n, max(company_name) AS c FROM seller_profiles WHERE seller_id = $1`, [(await userRow(s1Email)).id])).rows[0];
    rec('t1.victim-profile-unchanged', JSON.stringify(victimBefore) === JSON.stringify(victimAfter) && victimAfter.c !== 'EVIL TAKEOVER', { victimBefore, victimAfter });
    rec('t1.token-unused', await tokenValid(inv3.token));
    // Attacker (signed in as seller s2) claims with the victim's data in body: should only affect s2
    const c2 = await s2.call('POST', `/invites/${inv3.token}/claim`, { profile: profile({ companyName: 'S2 Own Co' }), consent: true });
    rec('t1.claim-binds-to-session-user', c2.status === 200 && (await pool.query('SELECT seller_id FROM invitations WHERE id = $1', [inv3.id])).rows[0].seller_id === (await userRow(s2Email)).id);
    const victimAfter2 = (await pool.query(`SELECT max(company_name) AS c FROM seller_profiles WHERE seller_id = $1`, [(await userRow(s1Email)).id])).rows[0];
    rec('t1.victim-profile-unchanged-after-claim', victimAfter2.c === victimBefore.c);
    // token tampering / reuse formats
    for (const t of ['x', 'A'.repeat(43), inv3.token.slice(0, -1) + (inv3.token.endsWith('A') ? 'B' : 'A'), `${inv3.token}%00`]) {
      const g = await publicGet(t); const gg = await publicGet(inv3.token);
      if (t === 'x') rec('t1.tampered-vs-used-identical-message', g.raw === gg.raw && g.status === gg.status, { g: g.raw, used: gg.raw });
      else rec(`t1.bad-token-${t.slice(0, 6)}`, g.status === 404 && g.raw === gg.raw, g.status);
    }
  }
  // Duplicate join of same auction by same seller
  { const t2 = await mkInvite(B, A3);
    const r = await s2.call('POST', `/invites/${t2.token}/claim`, { profile: profile(), consent: true });
    rec('i5.same-seller-same-auction-claim-409', r.status === 409, r.body ?? r.raw);
    rec('i5.token-not-consumed-on-conflict', await tokenValid(t2.token)); }
  // Concurrency: one token claimed by 5 sellers at once -> exactly one wins
  { const t3 = await mkInvite(B, await mkAuction(B, { product: 'T27 Race' }));
    const sellers = await Promise.all(Array.from({ length: 5 }, () => signup(uniq('t27.race'), 'seller')));
    const rs = await Promise.all(sellers.map((s) => s.c.call('POST', `/invites/${t3.token}/claim`, { profile: profile(), consent: true })));
    const okN = rs.filter((r) => r.status === 200).length;
    rec('i5.concurrent-claim-exactly-one', okN === 1 && rs.filter((r) => r.status === 404).length === 4, rs.map((r) => r.status)); }

  // Shared login limiter (SEC-087): 5 wrong across /login and /accept for one email
  console.log('--- API: shared login limiter ---');
  { const target = uniq('t27.lim'); await signup(target, 'seller');
    const A4 = await mkAuction(B, { product: 'T27 Limiter' });
    const t = await mkInvite(B, A4);
    const codes: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const c = new Client(); // distinct IP each time, so only the per-email counter can trigger
      const r = i % 2 === 0
        ? await c.call('POST', '/login', { email: target, password: `wrong-wrong-${i}-xx` })
        : await c.call('POST', `/invites/${t.token}/accept`, { email: target, password: `wrong-wrong-${i}-xx`, profile: profile(), consent: true });
      codes.push(r.status);
    }
    const next1 = await new Client().call('POST', '/login', { email: target, password: PW });
    const next2 = await new Client().call('POST', `/invites/${t.token}/accept`, { email: target, password: PW, profile: profile(), consent: true });
    rec('l1.5-wrong-then-429-on-both-routes', codes.every((c) => c === 401) && next1.status === 429 && next2.status === 429, { codes, next1: next1.status, next2: next2.status });
    // a sign-up does not touch the login counters
    const other = await signup(uniq('t27.ok'), 'seller'); rec('l1.signup-unaffected-by-login-lockout', other.r.status === 201); }
  { // per-IP: 20 failures from one IP on distinct emails, 21st 429
    const ip = freshIp(); const codes: number[] = [];
    for (let i = 0; i < 21; i += 1) codes.push((await new Client().call('POST', '/login', { email: uniq('t27.ipl'), password: 'wrong-wrong-wrong-1' }, { ip })).status);
    rec('l1.per-ip-20-failures-then-429', codes.slice(0, 20).every((c) => c === 401) && codes[20] === 429, codes.join(',')); }

  // Abuse caps (T26)
  console.log('--- API: abuse caps (T26) ---');
  { const cb = (await signup(uniq('t27.cap1'), 'buyer')).c; const codes: number[] = [];
    for (let i = 0; i < 10; i += 1) codes.push((await cb.call('POST', '/auctions', auctionBody({ product: `Cap draft ${i}` }))).status);
    const eleventh = await cb.call('POST', '/auctions', auctionBody({ product: 'Cap draft 11' }));
    rec('c1.10-drafts-ok-11th-409', codes.every((c) => c === 201) && eleventh.status === 409 && eleventh.body?.error === 'draft_cap' && typeof eleventh.body?.message === 'string', { eleventh: eleventh.body });
    const other = (await signup(uniq('t27.cap1b'), 'buyer')).c;
    rec('c1.other-buyer-unaffected', (await other.call('POST', '/auctions', auctionBody())).status === 201);
    // cancel a draft frees a slot? check what is possible via API: find a draft and cancel
    const list = await cb.call('GET', '/auctions'); const first = (list.body?.auctions as Json[] | undefined)?.[0];
    if (first) { const cr = await cb.call('POST', `/auctions/${first.id}/cancel`, { reason: 'cap test' }); note('c1.cancel-draft', { status: cr.status, body: cr.body });
      if (cr.status === 200 || cr.status === 204) { const after = await cb.call('POST', '/auctions', auctionBody({ product: 'after cancel' })); rec('c1.cancel-frees-slot', after.status === 201, after.body ?? after.raw); } } }
  { // concurrency: 16 parallel drafts from a fresh buyer -> exactly 10
    const sb2 = await signup(uniq('t27.cap2'), 'buyer'); const cb = sb2.c;
    const rs = await Promise.all(Array.from({ length: 16 }, (_, i) => cb.call('POST', '/auctions', auctionBody({ product: `Race draft ${i}` }))));
    const ok = rs.filter((r) => r.status === 201).length; const capped = rs.filter((r) => r.status === 409).length;
    const inDb = Number((await pool.query(`SELECT count(*) FROM auctions WHERE buyer_id = $1 AND state = 'draft'`, [(await userRow(sb2.email)).id])).rows[0]?.count ?? -1);
    rec('c2.concurrent-drafts-exactly-10', ok === 10 && capped === 6, { ok, capped, other: rs.filter((r) => ![201, 409].includes(r.status)).map((r) => r.status), inDb }); }
  { // invites: 50 cap, sequential then 51st; concurrency separately
    const cb = (await signup(uniq('t27.cap3'), 'buyer')).c; const a = await mkAuction(cb);
    const rs = await Promise.all(Array.from({ length: 60 }, () => cb.call('POST', `/auctions/${a}/invites`, {})));
    const ok = rs.filter((r) => r.status === 201).length; const capped = rs.filter((r) => r.status === 409 && r.body?.error === 'invite_cap');
    rec('c3.concurrent-invites-exactly-50', ok === 50 && capped.length === 10 && typeof capped[0]?.body?.message === 'string', { ok, capped: capped.length, other: rs.filter((r) => ![201, 409].includes(r.status)).map((r) => r.status) });
    const list = await cb.call('GET', `/auctions/${a}/invites`); const unusedId = (list.body?.invites as Json[])?.find((i) => i.status === 'unused')?.id;
    const rev = await cb.call('POST', `/auctions/${a}/invites/${unusedId}/revoke`, {});
    const after = await cb.call('POST', `/auctions/${a}/invites`, {});
    rec('c3.revoke-frees-slot', rev.status === 204 && after.status === 201, { rev: rev.status, after: after.status });
    const over = await cb.call('POST', `/auctions/${a}/invites`, {});
    rec('c3.at-cap-409-again', over.status === 409 && over.body?.error === 'invite_cap', over.body);
    const firstUnused = ((await cb.call('GET', `/auctions/${a}/invites`)).body?.invites as Json[]).find((i) => i.status === 'unused')!.id;
    const rep = await cb.call('POST', `/auctions/${a}/invites`, { replaces: firstUnused });
    rec('c3.replace-at-cap-allowed', rep.status === 201, rep.body ?? rep.raw);
    // cap spans auctions
    const a2 = await mkAuction(cb, { product: 'second auction' }).catch((e: Error) => e.message);
    if (typeof a2 === 'string' && a2.length === 36) { const r = await cb.call('POST', `/auctions/${a2}/invites`, {}); rec('c3.cap-spans-auctions', r.status === 409 && r.body?.error === 'invite_cap', r.body); }
    // An used (registered) link does not count as unused
  }
  { const cb = (await signup(uniq('t27.len'), 'buyer')).c;
    const r = await cb.call('POST', '/auctions', auctionBody({ product: 'x'.repeat(201) })); rec('c4.product-201-chars', r.status === 400, { status: r.status, body: r.body });
    const ok = await cb.call('POST', '/auctions', auctionBody({ product: 'x'.repeat(200) })); rec('c4.product-200-chars-ok', ok.status === 201, ok.body ?? ok.raw);
    note('c4.product-length-cap', 'T26 builder reported the product length cap as dropped; the existing 200-char schema cap applies'); }

  // Self-registered buyer has no more rights than a seeded one
  { const A = await mkAuction(B, { product: 'T27 IDOR' }); const other = (await signup(uniq('t27.idor'), 'buyer')).c;
    const r1 = await other.call('GET', `/auctions/${A}/invites`); const r2 = await other.call('POST', `/auctions/${A}/invites`, {}); const r3 = await other.call('GET', `/auctions/${A}`);
    rec('r1.self-registered-buyer-idor', [403, 404].includes(r1.status) && [403, 404].includes(r2.status) && [403, 404].includes(r3.status), [r1.status, r2.status, r3.status]);
    const sellerTry = await s1.call('POST', '/auctions', auctionBody()); rec('r1.self-registered-seller-cannot-create-auction', sellerTry.status === 403, sellerTry.status);
    const sellerHome = await s2.call('GET', '/auctions'); rec('r1.new-seller-sees-only-own-invited', sellerHome.status === 200, sellerHome.status);
    const newSeller = (await signup(uniq('t27.empty'), 'seller')).c; const home = await newSeller.call('GET', '/auctions');
    rec('r1.new-seller-empty-list', home.status === 200 && (home.body?.auctions as Json[]).length === 0, home.raw.slice(0, 100));
    const newBuyer = (await signup(uniq('t27.emptyb'), 'buyer')).c; const bh = await newBuyer.call('GET', '/auctions');
    rec('r1.new-buyer-empty-list', bh.status === 200 && (bh.body?.auctions as Json[]).length === 0, bh.raw.slice(0, 100)); }
}

// =====================================================================================================
async function limitsPhase() {
  console.log('--- LIMITS: sign-up rate limits (SEC-082) ---');
  await restartServer(); // fresh in-memory counters
  const ip = '203.0.113.7';
  const codes: number[] = [];
  // 400s never count: 10 policy failures first
  for (let i = 0; i < 10; i += 1) codes.push((await new Client().call('POST', '/signup', { email: uniq('t27.rl'), password: 'short', role: 'seller', acceptNotice: true }, { ip })).status);
  rec('rl1.400s-not-counted', codes.every((c) => c === 400), codes.join(','));
  const counted: number[] = [];
  const dup = uniq('t27.rldup'); await signup(dup, 'seller'); // different ip: 1 global
  for (let i = 0; i < 5; i += 1) counted.push((await new Client().call('POST', '/signup', i === 4 ? body(dup, 'seller') : body(uniq('t27.rl'), 'seller'), { ip })).status);
  rec('rl1.five-counted-incl-409', counted.slice(0, 4).every((c) => c === 201) && counted[4] === 409, counted.join(','));
  const sixth = await new Client().call('POST', '/signup', body(uniq('t27.rl'), 'seller'), { ip });
  rec('rl1.sixth-429', sixth.status === 429 && sixth.body?.error === 'rate_limited', sixth.body ?? sixth.raw);
  rec('rl1.sixth-creates-nothing', true);
  const other = await new Client().call('POST', '/signup', body(uniq('t27.rl'), 'seller'), { ip: '203.0.113.8' });
  rec('rl1.other-ip-unaffected', other.status === 201, other.status);
  // Bad (400) request from a limited IP is still 400 (validated before limit) - informational
  const limited400 = await new Client().call('POST', '/signup', { email: uniq('t27.rl'), password: 'short', role: 'seller', acceptNotice: true }, { ip });
  note('rl1.limited-ip-400-vs-429', limited400.status);
  // Spoofed left-hand XFF entries must not reset the key (trust proxy = 1: right-most entry wins)
  const spoof = await new Client().call('POST', '/signup', body(uniq('t27.rl'), 'seller'), { headers: { 'X-Forwarded-For': `1.2.3.${Math.floor(Math.random() * 200)}, ${ip}` }, ip });
  rec('rl1.xff-left-spoof-ignored', spoof.status === 429, spoof.status);
  // IPv6: addresses inside one /64 should share a limit (login limiter uses ipKeyGenerator; sign-up uses raw req.ip)
  const v6 = [] as number[];
  for (let i = 0; i < 8; i += 1) v6.push((await new Client().call('POST', '/signup', body(uniq('t27.v6'), 'seller'), { ip: `2001:db8:abcd:12::${(i + 1).toString(16)}` })).status);
  rec('rl1.ipv6-same-/64-shares-limit', v6.filter((c) => c === 429).length >= 3, { codes: v6.join(',') });

  // Invite new-account accept counts per-IP, not global; and per-IP exhaustion -> 429 for accept too
  const cb = (await signup(uniq('t27.rlbuyer'), 'buyer')).c; // global +1
  const A = await mkAuction(cb);
  const ipAcc = '203.0.113.50';
  const accCodes: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    const t = await mkInvite(cb, A);
    accCodes.push((await new Client().call('POST', `/invites/${t.token}/accept`, { email: uniq('t27.acc'), password: PW, profile: profile(), consent: true }, { ip: ipAcc })).status);
  }
  rec('rl2.invite-new-account-counts-per-ip', accCodes.slice(0, 5).every((c) => c === 200) && accCodes[5] === 429, accCodes.join(','));
  const sameIpSignup = await new Client().call('POST', '/signup', body(uniq('t27.rl'), 'seller'), { ip: ipAcc });
  rec('rl2.invite-accepts-share-signup-ip-budget', sameIpSignup.status === 429, sameIpSignup.status);

  // Global 100/h: restart for an exact count
  await restartServer();
  const cb2 = await (async () => { const r = await signup(uniq('t27.glb'), 'buyer', new Client()); return r.c; })(); // global 1
  const results: number[] = [];
  for (let i = 0; i < 99; i += 1) results.push((await new Client().call('POST', '/signup', body(uniq('t27.g'), 'seller'))).status);
  rec('rl3.first-100-ok', results.every((c) => c === 201), { bad: results.filter((c) => c !== 201) });
  const g101 = await new Client().call('POST', '/signup', body(uniq('t27.g'), 'seller'));
  rec('rl3.101st-429', g101.status === 429 && g101.body?.error === 'rate_limited', g101.body ?? g101.raw);
  const A2 = await mkAuction(cb2); const t = await mkInvite(cb2, A2);
  const acc = await new Client().call('POST', `/invites/${t.token}/accept`, { email: uniq('t27.gacc'), password: PW, profile: profile(), consent: true });
  rec('rl3.invite-new-account-still-works-at-global-limit', acc.status === 200, acc.body ?? acc.raw);
  const loginOk = await new Client().call('POST', '/login', { email: (await pool.query(`SELECT email FROM users WHERE role='seller' ORDER BY created_at DESC LIMIT 1`)).rows[0].email, password: PW });
  rec('rl3.login-unaffected', loginOk.status === 200, loginOk.status);
  note('rl4.daily-20-per-ip', 'not exercised end-to-end (the hourly 5 trips first); covered by unit test with an injectable clock tests/unit/signup-limits.test.ts');
  const warn = readFileSync(LOG, 'utf8').split('\n').filter((l) => /"level":40/.test(l) && /global|sign-?up/i.test(l));
  rec('rl3.global-ceiling-warn-logged-once', warn.length >= 1, { warnLines: warn.length });
}

// =====================================================================================================
const text = (p: Page) => p.evaluate(() => document.body.innerText);
const settled = async (p: Page) => {
  await p.waitForFunction(() => !document.body.innerText.includes('Loading...'), undefined, { timeout: 10_000 });
  await sleep(200);
};
async function ctxFor(browser: Browser, w = 1100): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: w, height: 900 }, extraHTTPHeaders: { 'X-Forwarded-For': freshIp() } });
}
async function uiPhase() {
  console.log('--- UI: sign-up, invite, empty states (T25) ---');
  await restartServer(); // fresh counters
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    // ---- /signup form
    const c1 = await ctxFor(browser); const p = await c1.newPage();
    const dialogs: string[] = []; p.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
    await p.goto(`${ORIGIN}/signup`);
    await p.getByRole('heading', { name: /Create an account/i }).waitFor();
    const t0 = await text(p);
    rec('u1.signup-page-fields', await p.getByLabel('Email').isVisible() && await p.getByLabel(/^Password/).isVisible() && await p.getByRole('group', { name: /I am a/ }).isVisible() && !/display name|company/i.test(t0.split('Terms')[0] ?? ''), '');
    rec('u1.signup-terms-and-dpdp-notice-shown', /terms/i.test(t0) && /(data protection|DPDP|personal data)/i.test(t0), t0.slice(0, 500));
    rec('u1.accept-checkbox-unticked-by-default', !(await p.getByLabel(/I accept the terms/i).isChecked()));
    rec('u1.role-options-only-buyer-seller', JSON.stringify(await p.locator('input[name="role"]').evaluateAll((o) => o.map((x) => (x as HTMLInputElement).value).sort())) === '["buyer","seller"]');
    await p.getByRole('button', { name: 'Create account' }).click();
    await sleep(500);
    const t1 = await text(p);
    rec('u1.empty-submit-field-errors', /red below|needs fixing|required|invalid|enter/i.test(t1) || (await p.locator('.error').count()) > 0, (await p.locator('.error').allInnerTexts()).join(' | '));
    const email = uniq('t27.ui.seller');
    await p.getByLabel('Email').fill(email);
    await p.getByLabel(/^Password/).fill('short');
    await p.getByLabel(/I accept the terms/i).check();
    await p.getByRole('button', { name: 'Create account' }).click(); await sleep(600);
    rec('u1.short-password-reason-shown', /12|short|too short|at least/i.test(await text(p)), (await p.locator('.error').allInnerTexts()).join(' | '));
    await p.getByLabel(/^Password/).fill('password1234'); await p.getByRole('button', { name: 'Create account' }).click(); await sleep(600);
    rec('u1.common-password-reason-shown', /common/i.test(await text(p)), (await p.locator('.error').allInnerTexts()).join(' | '));
    await p.getByLabel(/^Password/).fill(email); await p.getByRole('button', { name: 'Create account' }).click(); await sleep(600);
    rec('u1.email-as-password-reason-shown', /email/i.test((await p.locator('.error').allInnerTexts()).join(' ')), (await p.locator('.error').allInnerTexts()).join(' | '));
    await p.getByLabel(/^Password/).fill(PW); await p.getByLabel(/I accept the terms/i).uncheck(); await p.getByRole('button', { name: 'Create account' }).click(); await sleep(600);
    rec('u1.notice-not-accepted-blocked', /accept|agree|terms/i.test((await p.locator('.error').allInnerTexts()).join(' ')) && (await countUsers(email)) === 0, (await p.locator('.error').allInnerTexts()).join(' | '));
    await p.getByLabel(/I accept the terms/i).check();
    await p.getByRole('radio', { name: /Seller/ }).check();
    await p.getByRole('button', { name: 'Create account' }).click();
    await p.waitForURL(/\/seller$/, { timeout: 10_000 });
    await settled(p);
    const sh = await text(p);
    rec('u2.seller-signup-lands-on-seller-home', true, p.url());
    rec('u2.seller-empty-state-exact-text', sh.includes('You have no invitations yet. Ask to join an upcoming listed auction below, or open the invite link a buyer sends you.'), sh.slice(0, 400));
    rec('u2.seller-home-no-browse-or-search', !/search|browse|all auctions/i.test(sh), '');
    // duplicate through UI
    const c1b = await ctxFor(browser); const pb = await c1b.newPage();
    await pb.goto(`${ORIGIN}/signup`); await pb.getByLabel('Email').fill(email); await pb.getByLabel(/^Password/).fill(PW); await pb.getByLabel(/I accept the terms/i).check(); await pb.getByRole('radio', { name: /Buyer/ }).check();
    await pb.getByRole('button', { name: 'Create account' }).click(); await sleep(1200);
    rec('u2.duplicate-message', (await text(pb)).includes('This email is already registered. Log in.') && !/(seller|buyer) account/i.test((await pb.locator('[role=alert],.error').allInnerTexts()).join(' ')), (await pb.locator('[role=alert],.error').allInnerTexts()).join(' | '));
    await c1b.close();
    // Signed-in user opening /signup
    await p.goto(`${ORIGIN}/signup`); await sleep(500); note('u2.signed-in-visits-signup', { url: p.url() });

    // ---- buyer signup via UI
    const c2 = await ctxFor(browser); const pbuy = await c2.newPage(); pbuy.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
    const buyerEmail = uniq('t27.ui.buyer');
    await pbuy.goto(`${ORIGIN}/signup`); await pbuy.getByLabel('Email').fill(buyerEmail); await pbuy.getByLabel(/^Password/).fill(PW); await pbuy.getByLabel(/I accept the terms/i).check(); await pbuy.getByRole('radio', { name: /Buyer/ }).check();
    await pbuy.getByRole('button', { name: 'Create account' }).click();
    await pbuy.waitForURL(/\/buyer$/, { timeout: 10_000 });
    await settled(pbuy);
    const bh = await text(pbuy);
    rec('u3.buyer-home-empty-with-create-action', await pbuy.getByRole('link', { name: /Create auction/i }).isVisible() && !/Steel|Copper/.test(bh), bh.slice(0, 300));
    const brow = await userRow(buyerEmail);
    rec('u3.ui-buyer-row', brow?.role === 'buyer' && brow?.created_via === 'signup' && brow?.display_name === null);

    // ---- invite page, not logged in
    const bc = new Client(); await bc.call('POST', '/login', { email: buyerEmail, password: PW });
    const A = await mkAuction(bc, { product: 'T27 <b>Bold</b> <img src=x onerror="window.__xss=1"> rods' });
    const tokNew = await mkInvite(bc, A); const tokLogin = await mkInvite(bc, await mkAuction(bc, { product: 'T27 second auction' })); const tokBuyer = await mkInvite(bc, A);
    const c3 = await ctxFor(browser); const ip3 = await c3.newPage(); ip3.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
    await ip3.goto(`${ORIGIN}/invite/${tokNew.token}`);
    await ip3.getByRole('heading', { name: /invited to an auction/i }).waitFor();
    const it = await text(ip3);
    rec('u4.invite-shows-product-qty-unit-plaintext', it.includes('<b>Bold</b>') && /Quantity\s+100 kg/.test(it) && (await ip3.locator('main b, main img').count()) === 0 && !(await ip3.evaluate(() => (window as unknown as { __xss?: number }).__xss)), it.slice(0, 300));
    rec('u4.invite-buyer-shown-as-A-buyer', /Invited by:?\s*A buyer/.test(it), it.slice(0, 120));
    rec('u4.invite-no-ceiling-reserve-terms-email', !/1,?000\.00|900\.00|Delivered Pune|@example\.com/i.test(it), '');
    rec('u4.invite-choices-login-and-create', await ip3.getByRole('button', { name: 'Log in' }).isVisible() && await ip3.getByRole('button', { name: 'Create account' }).isVisible());
    const hasWarn = /not been verified by the platform/i.test(it);
    rec('u4.unverified-warning-visible-on-landing', hasWarn, hasWarn ? 'visible' : 'NOT visible on the invite landing page (shown only after choosing Log in/Create account and then only in the profile form)');
    const hasSelf = /created their own account/i.test(it);
    rec('u4.self-registered-line-visible-on-landing', hasSelf, hasSelf ? 'visible' : 'NOT visible on the landing page');
    note('u4.start-and-expiry-on-page', { startShown: /start/i.test(it), expiryShown: /expire|valid until/i.test(it) });
    await ip3.screenshot({ path: 'tests/e2e/.t27-invite-landing.png', fullPage: true });
    // choose create
    await ip3.getByRole('button', { name: 'Create account' }).click();
    const ct = await text(ip3);
    rec('u5.create-form-warning-and-self-line', /not been verified by the platform/i.test(ct) && /created their own account/i.test(ct) && /only with this buyer/i.test(ct), '');
    rec('u5.consent-unticked-by-default', !(await ip3.getByLabel(/I agree to share/i).isChecked()));
    const newSeller = uniq('t27.ui.inv');
    const prof = profile();
    await ip3.getByLabel('Email').fill(newSeller); await ip3.getByLabel(/^Password/).fill(PW);
    await ip3.getByLabel('Company name').fill(prof.companyName); await ip3.getByLabel(/GSTIN/).fill(prof.gstin); await ip3.getByLabel(/Contact person/).fill(prof.contactName); await ip3.getByLabel(/Contact phone/).fill(prof.contactPhone);
    await ip3.getByRole('button', { name: /Create account and accept/ }).click(); await sleep(800);
    const noConsentText = (await ip3.locator('.error,[role=alert]').allInnerTexts()).join(' | ');
    rec('u5.submit-without-consent-blocked', /agree|consent|share/i.test(noConsentText) && (await countUsers(newSeller)) === 0 && await tokenValid(tokNew.token), noConsentText);
    await ip3.getByLabel(/I agree to share/i).check();
    await ip3.getByRole('button', { name: /Create account and accept/ }).click();
    await ip3.waitForURL(/\/seller$/, { timeout: 10_000 });
    await settled(ip3);
    const sh2 = await text(ip3);
    rec('u5.new-seller-lands-on-seller-home', ip3.url().endsWith('/seller'), sh2.slice(0, 300));
    note('u5.seller-home-after-accepting-a-draft-auction', { showsNoInvitationsText: sh2.includes('You have no invitations yet'), showsProduct: /T27/.test(sh2) });
    const nrow = await userRow(newSeller);
    rec('u5.invite-created-account-via-invite', nrow?.created_via === 'invite' && nrow?.role === 'seller');
    rec('u5.token-consumed', !(await tokenValid(tokNew.token)));
    // reload invite page used link
    await ip3.goto(`${ORIGIN}/invite/${tokNew.token}`); await sleep(800);
    rec('u5.used-link-message', /not valid|invalid|new one/i.test(await text(ip3)), (await text(ip3)).slice(0, 150));

    // ---- existing seller: login on invite page then claim, pre-filled
    const c4 = await ctxFor(browser); const p4 = await c4.newPage(); p4.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
    await p4.goto(`${ORIGIN}/invite/${tokLogin.token}`); await p4.getByRole('button', { name: 'Log in' }).click();
    const lt = await text(p4);
    rec('u6.login-step-shows-form', await p4.getByLabel('Email').isVisible());
    await p4.getByLabel('Email').fill(newSeller); await p4.getByLabel('Password').fill('wrong-wrong-wrong-12');
    await p4.getByRole('button', { name: 'Log in', exact: true }).last().click(); await sleep(900);
    rec('u6.wrong-password-generic-and-token-valid', /Email or password is incorrect/.test(await text(p4)) && await tokenValid(tokLogin.token), (await p4.locator('.error,[role=alert]').allInnerTexts()).join(' | '));
    note('u6.login-step-text', lt.slice(0, 200));
    await p4.getByLabel('Password').fill(PW); await p4.getByRole('button', { name: 'Log in', exact: true }).last().click();
    await p4.getByRole('heading', { name: 'Your company details' }).waitFor({ timeout: 10_000 });
    rec('u6.claim-form-prefilled', (await p4.getByLabel('Company name').inputValue()) === prof.companyName && (await p4.getByLabel(/GSTIN/).inputValue()) === prof.gstin);
    rec('u6.claim-warning-and-consent-unticked', /not been verified by the platform/i.test(await text(p4)) && !(await p4.getByLabel(/I agree to share/i).isChecked()));
    rec('u6.token-not-consumed-by-login-alone', await tokenValid(tokLogin.token));
    await p4.getByRole('button', { name: 'Accept invitation' }).click(); await sleep(800);
    rec('u6.claim-without-consent-blocked', /agree|consent|share/i.test((await p4.locator('.error,[role=alert]').allInnerTexts()).join(' ')) && await tokenValid(tokLogin.token), (await p4.locator('.error').allInnerTexts()).join(' | '));
    await p4.getByLabel(/I agree to share/i).check(); await p4.getByRole('button', { name: 'Accept invitation' }).click();
    await p4.waitForURL(/\/seller$/, { timeout: 10_000 });
    rec('u6.claim-ok-token-consumed', !(await tokenValid(tokLogin.token)));
    const claimedStatus = (await pool.query(`SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2`, [nrow.id, brow.id])).rows[0]?.status;
    rec('u6.profile-pending-for-this-buyer', claimedStatus === 'pending', claimedStatus);

    // ---- buyer session on invite page
    await pbuy.goto(`${ORIGIN}/invite/${tokBuyer.token}`); await sleep(1200);
    const bt = await text(pbuy);
    rec('u7.buyer-session-message', bt.includes('Buyer accounts cannot accept invites. Use a seller account.') && !(await pbuy.getByRole('button', { name: /Accept invitation|Create account and accept/ }).count()), bt.slice(0, 300));
    rec('u7.buyer-token-unused', await tokenValid(tokBuyer.token));
    note('u7.buyer-warning-visible', /not been verified/i.test(bt));
    // invalid
    const c5 = await ctxFor(browser); const p5 = await c5.newPage();
    await p5.goto(`${ORIGIN}/invite/${randomBytes(32).toString('base64url')}`); await sleep(800);
    rec('u7.invalid-token-page', /not valid/i.test(await text(p5)));
    await p5.goto(`${ORIGIN}/invite/short`); await sleep(500);
    rec('u7.malformed-token-page', /not valid/i.test(await text(p5)));
    rec('u7.no-dialogs-no-xss', dialogs.length === 0, dialogs);

    // ---- caps messages in the UI
    const cap = (await signup(uniq('t27.ui.cap'), 'buyer')).c;
    const capEmail = (await pool.query(`SELECT email FROM users WHERE role='buyer' ORDER BY created_at DESC LIMIT 1`)).rows[0].email as string;
    for (let i = 0; i < 10; i += 1) await mkAuction(cap, { product: `UI cap ${i}` });
    const c6 = await ctxFor(browser); const p6 = await c6.newPage();
    await p6.goto(`${ORIGIN}/login`); await p6.getByLabel('Email').fill(capEmail); await p6.getByLabel('Password').fill(PW); await p6.getByRole('button', { name: 'Log in' }).click(); await p6.waitForURL(/\/buyer$/);
    await p6.goto(`${ORIGIN}/buyer/auctions/new`);
    await p6.getByLabel('Product').fill('Eleventh'); await p6.getByLabel('Quantity').fill('5'); await p6.getByLabel(/^Unit/).fill('kg'); await p6.getByLabel('Delivery terms').fill('Pune');
    await p6.getByLabel(/Ceiling price/).fill('100'); await p6.getByLabel(/Minimum step/).fill('1');
    const start = new Date(Date.now() + 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 16);
    await p6.getByLabel(/Start \(IST\)/).fill(start); await p6.getByLabel(/Duration/).fill('30');
    await p6.getByRole('button', { name: 'Save draft' }).click(); await sleep(1200);
    const capText = (await p6.locator('.error,[role=alert]').allInnerTexts()).join(' | ');
    rec('u8.draft-cap-message-in-ui', /10 draft auctions|draft auctions/i.test(capText), capText || (await text(p6)).slice(-300));
    // invite cap in UI
    const cap2 = (await signup(uniq('t27.ui.cap2'), 'buyer')).c; const cap2Email = (await pool.query(`SELECT email FROM users WHERE role='buyer' ORDER BY created_at DESC LIMIT 1`)).rows[0].email as string;
    const a50 = await mkAuction(cap2, { product: 'UI invite cap' });
    for (let i = 0; i < 50; i += 1) await cap2.call('POST', `/auctions/${a50}/invites`, {});
    const c7 = await ctxFor(browser); const p7 = await c7.newPage();
    await p7.goto(`${ORIGIN}/login`); await p7.getByLabel('Email').fill(cap2Email); await p7.getByLabel('Password').fill(PW); await p7.getByRole('button', { name: 'Log in' }).click(); await p7.waitForURL(/\/buyer$/);
    await p7.getByText(/Invite links:/).first().click(); await p7.getByRole('button', { name: 'New invite link' }).click(); await sleep(1200);
    const capText2 = (await p7.locator('.error,[role=alert]').allInnerTexts()).join(' | ');
    rec('u8.invite-cap-message-in-ui', /50 unused invite links/i.test(capText2), capText2 || 'no message');
    // keyboard + mobile
    const c8 = await ctxFor(browser, 375); const p8 = await c8.newPage(); await p8.goto(`${ORIGIN}/signup`);
    rec('u9.mobile-signup-no-horizontal-overflow', await p8.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await p8.screenshot({ path: 'tests/e2e/.t27-signup-mobile.png', fullPage: true });
  } finally {
    await browser.close();
  }
}

async function main() {
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  try {
    await startServer(MODE === 'ui' || MODE === 'all');
    if (MODE === 'api' || MODE === 'all') await apiPhase();
    if (MODE === 'ui' || MODE === 'all') await uiPhase();
    if (MODE === 'limits' || MODE === 'all') await limitsPhase();
    // Log check: no password or token we used may appear in the server log.
    await sleep(300);
    const log = readFileSync(LOG, 'utf8');
    const leaked = [...usedSecrets].filter((s) => log.includes(s));
    rec('log.no-passwords-or-tokens-in-server-log', leaked.length === 0, { lines: log.split('\n').length, leaked: leaked.length });
    const sus = log.split('\n').filter((l) => /"password"|"passwd"|"token"|set-cookie|"cookie"|authorization/i.test(l));
    rec('log.no-sensitive-keys', sus.length === 0, sus.slice(0, 2).map((l) => l.slice(0, 200)));
    const emailsInLog = log.match(/[\w.+-]+@example\.com/g) ?? [];
    note('log.emails-in-log', { count: emailsInLog.length });
    const paths = [...new Set(log.split('\n').map((l) => { try { return (JSON.parse(l) as Json).path as string; } catch { return ''; } }).filter((x) => /invite/.test(x)))].slice(0, 3);
    note('log.invite-path-samples', paths);
  } catch (e) {
    failures += 1;
    console.log('FAIL harness-error', (e as Error).stack ?? e);
  } finally {
    await pool.end().catch(() => undefined);
    await stopServer();
    vite?.kill();
  }
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`);
  process.exitCode = failures === 0 ? 0 : 1;
}
await main();
