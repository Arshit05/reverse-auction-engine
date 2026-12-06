/// <reference lib="dom" />
// U09 UI gate harness (tester). Needs the server from u09-server.ts (production build, https proxy, extra strict CSP) on a
// scratch database. Modes (argv[2]): seed | shots | flow | keyboard | csp | all-after-seed. State file: U09_STATE.
//   SCRATCH_DB=u09_scratch node --env-file=.env tests/e2e/scratch-db.ts run tests/e2e/u09-ui.ts seed
// Only test code: never touches the dev database or the dev server.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chromium, type Browser, type BrowserContext } from '@playwright/test';
import pg from 'pg';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { seedBuyer } from '../../scripts/seed-buyer.ts';

const API_PORT = Number(process.env.U09_API_PORT ?? 3200);
const PROXY_PORT = Number(process.env.U09_PROXY_PORT ?? 8445);
const ORIGIN = `https://localhost:${PROXY_PORT}`;
const BACKEND = `http://127.0.0.1:${API_PORT}`;
const STATE = process.env.U09_STATE ?? 'u09-state.json';
const SHOTS = process.env.U09_SHOTS ?? 'u09-shots';
const WIDTHS = [1280, 768, 390];
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const rec = (id: string, pass: boolean, detail: unknown = '') => {
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 600));
};
const note = (id: string, detail: unknown) => console.log(`NOTE ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 900));

class Api {
  cookie = '';
  readonly ip = `10.${1 + (randomBytes(1)[0]! % 250)}.${randomBytes(1)[0]}.${1 + (randomBytes(1)[0]! % 250)}`;
  async call(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { Origin: ORIGIN, 'X-Forwarded-For': this.ip, 'X-Forwarded-Proto': 'https' };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BACKEND}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sid = res.headers.getSetCookie().find((c) => c.startsWith('__Host-sid='));
    if (sid) this.cookie = sid.split(';')[0]!;
    const raw = await res.text();
    let parsed: Json | null = null;
    try { parsed = raw ? (JSON.parse(raw) as Json) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed, raw };
  }
}
async function openSocket(cookie: string): Promise<Socket> {
  const s = connectSocket(BACKEND, { transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: { Origin: ORIGIN, Cookie: cookie } });
  await new Promise<void>((res, rej) => { s.once('connect', () => res()); s.once('connect_error', rej); });
  return s;
}
const bidOn = async (s: Socket, auctionId: string, amount: string) => {
  await (s.timeout(8000).emitWithAck('join_auction', { auctionId }) as Promise<Json>);
  return (await s.timeout(8000).emitWithAck('place_bid', { auctionId, amount, requestId: randomUUID(), confirmedUnusual: false })) as Json;
};
const must = (r: { status: number; raw: string }, ok: number[], what: string) => {
  if (!ok.includes(r.status)) throw new Error(`${what}: ${r.status} ${r.raw.slice(0, 200)}`);
};

interface State {
  password: string; buyer: { email: string; id: string; cookie: string }; buyer2: { email: string; cookie: string };
  sellers: { email: string; id: string; company: string; cookie: string }[]; emptySeller: { email: string; cookie: string };
  auctions: Record<string, string>; inviteToken: string; reserve: string; startedAt: number;
}
const load = (): State => JSON.parse(readFileSync(STATE, 'utf8')) as State;

// ---------------------------------------------------------------- seed
async function seed() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  const password = `u09-${randomBytes(12).toString('base64url')}`;
  const tag = randomBytes(3).toString('hex');
  const buyerEmail = `u09.buyer.${tag}@example.com`;
  const buyerId = await seedBuyer(pool, buyerEmail, password, 'Kestrel Metals Pvt Ltd');
  const buyer2Email = `u09.buyer2.${tag}@example.com`;
  await seedBuyer(pool, buyer2Email, password, 'Quill Foods Pvt Ltd');
  const buyer = new Api();
  must(await buyer.call('POST', '/login', { email: buyerEmail, password }), [200], 'buyer login');
  const buyer2 = new Api();
  must(await buyer2.call('POST', '/login', { email: buyer2Email, password }), [200], 'buyer2 login');
  const now = new Date(String((await pool.query('SELECT clock_timestamp() AS t')).rows[0].t));
  const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
  const RESERVE = '871.43';
  const mk = async (product: string, startMs: number, durationMin: number, extra: Json = {}) => {
    const r = await buyer.call('POST', '/auctions', {
      product, qty: 100, unit: 'kg', deliveryTerms: 'Delivered to buyer plant, Pune. Payment within 30 days.', ceiling: '1000.00', reserve: RESERVE,
      step: '1.00', startAt: at(startMs), durationMin, ...extra,
    });
    must(r, [201], `create ${product}`);
    return String(r.body!.id);
  };
  const A: Record<string, string> = {};
  A.draft = await mk('Copper wire 2.5 mm (draft, no invites)', 3_600_000, 30);
  A.draftInv = await mk('Aluminium ingots (draft with invites)', 7_200_000, 45);
  A.upcoming = await mk('Galvanised sheets 0.8 mm', 7_200_000, 30);
  A.live = await mk('Steel rods 12 mm', 70_000, 25);
  A.flow = await mk('Brass fittings 1/2 inch', 70_000, 3);
  A.won = await mk('Hex bolts M10 (awarded)', 70_000, 1);
  A.nobid = await mk('Cable ties 200 mm (no bids)', 70_000, 1);
  A.reserve = await mk('Packing tape (reserve not met)', 70_000, 1);
  A.over = await mk('Welding rods (override)', 70_000, 1);
  A.cancel = await mk('Pallet wrap (to cancel)', 70_000, 5);
  // sellers
  const companies = ['Aarav Alloys LLP', 'Bhatt Steelworks Pvt Ltd', 'Coastal Forge Industries Ltd', 'Dhruv Metal Traders', 'Eklavya Castings'];
  const sellers: { email: string; id: string; company: string; api: Api }[] = [];
  const tokenFor = async (auction: string, label?: string) => {
    const r = await buyer.call('POST', `/auctions/${auction}/invites`, label ? { label } : {});
    must(r, [201, 200], `invite ${auction}`);
    return String(r.body!.url).split('/invite/')[1]!;
  };
  const plan: Record<string, number[]> = {
    draftInv: [0, 1, 2], upcoming: [0, 1, 2, 3, 4], live: [0, 1, 2, 3], flow: [0, 1, 2], won: [0, 1, 2], nobid: [0, 1, 2], reserve: [0, 1, 2], over: [0, 1, 2], cancel: [0, 1, 2],
  };
  for (let i = 0; i < companies.length; i += 1) {
    sellers.push({ email: `u09.s${i + 1}.${tag}@example.com`, id: '', company: companies[i]!, api: new Api() });
  }
  for (const [key, idx] of Object.entries(plan)) {
    for (const i of idx) {
      const s = sellers[i]!;
      const tok = await tokenFor(A[key]!, i === 0 ? `Contact ${companies[i]}` : undefined);
      const r = await s.api.call('POST', `/invites/${tok}/accept`, {
        consent: true, email: s.email, password, profile: { companyName: s.company, gstin: `27ABCDE${1100 + i}F1Z5`, contactName: `Contact ${i + 1}`, contactPhone: `+9198765001${i}0` },
      });
      if (r.status !== 200) {
        const r2 = await s.api.call('POST', `/invites/${tok}/claim`, { consent: true, profile: { companyName: s.company, gstin: `27ABCDE${1100 + i}F1Z5`, contactName: `Contact ${i + 1}`, contactPhone: `+9198765001${i}0` } });
        if (r2.status !== 200) throw new Error(`accept/claim ${key} s${i} ${r.status} ${r.raw.slice(0, 150)} / ${r2.status} ${r2.raw.slice(0, 150)}`);
      }
      if (!s.id) s.id = String((await s.api.call('GET', '/me')).body!.id);
    }
  }
  await pool.query(`UPDATE seller_profiles SET status = 'approved' WHERE seller_id = ANY($1::uuid[])`, [sellers.slice(0, 3).map((s) => s.id)]);
  // extra unused links on the draft (labelled) for the invite panel and the invite page
  const spare = await tokenFor(A.draftInv!, 'Fresh Fabrications');
  await tokenFor(A.draftInv!);
  // publish the rest
  for (const k of ['upcoming', 'live', 'flow', 'won', 'nobid', 'reserve', 'over', 'cancel']) {
    must(await buyer.call('POST', `/auctions/${A[k]}/publish`, {}), [204, 200], `publish ${k}`);
  }
  must(await buyer.call('POST', `/auctions/${A.upcoming}/sellers/${sellers[4]!.id}/reject`, { reason: 'Cannot verify GSTIN against the registry' }), [204], 'reject s5');
  for (const k of ['live', 'flow', 'won', 'reserve', 'over', 'cancel', 'nobid']) {
    for (const s of sellers.slice(0, 3)) must(await s.api.call('POST', `/auctions/${A[k]}/accept-rules`, { tcVersion: 'v0-placeholder' }), [204, 200], `rules ${k}`);
  }
  for (const s of sellers.slice(0, 3)) must(await s.api.call('POST', `/auctions/${A.upcoming}/accept-rules`, { tcVersion: 'v0-placeholder' }), [204, 200], 'rules upcoming');
  // empty seller via sign-up, empty buyer2 exists, sign-up screens use no account
  const empty = new Api();
  const emptyEmail = `u09.empty.${tag}@example.com`;
  must(await empty.call('POST', '/signup', { email: emptyEmail, password, role: 'seller', acceptNotice: true }), [201], 'empty seller signup');
  // wait for live, bid
  while (Date.now() < now.getTime() + 72_000) await sleep(400);
  const socks = await Promise.all(sellers.slice(0, 3).map((s) => openSocket(s.api.cookie)));
  const bids = async (k: string, prices: string[]) => { for (const [i, p] of prices.entries()) { const out = await bidOn(socks[i]!, A[k]!, p); if (!out.accepted) throw new Error(`bid ${k} ${i} ${JSON.stringify(out)}`); } };
  await bids('live', ['640.00', '598.00', '705.00']);
  await bids('won', ['600.00', '560.00', '700.00']);
  await bids('over', ['610.00', '575.00', '690.00']);
  await bids('reserve', ['950.00', '960.00', '980.00']);
  must(await buyer.call('POST', `/auctions/${A.cancel}/cancel`, { reason: 'Specification changed, we will re-issue the enquiry' }), [204, 200], 'cancel');
  for (const s of socks) s.close();
  const st = async (id: string) => String((await pool.query('SELECT state FROM auctions WHERE id = $1', [id])).rows[0].state);
  for (let i = 0; i < 200; i += 1) {
    const s = await Promise.all([st(A.won!), st(A.nobid!), st(A.reserve!), st(A.over!)]);
    if (s.every((x) => ['awarded', 'closed_no_winner'].includes(x))) break;
    await sleep(1000);
  }
  await sleep(1500);
  must(await buyer.call('POST', `/auctions/${A.over}/override`, { sellerId: sellers[0]!.id, reason: 'Closest delivery point and better payment terms' }), [200, 204], 'override');
  note('states', await Promise.all(Object.entries(A).map(async ([k, v]) => `${k}=${await st(v)}`)));
  const state: State = {
    password, buyer: { email: buyerEmail, id: buyerId, cookie: buyer.cookie }, buyer2: { email: buyer2Email, cookie: buyer2.cookie },
    sellers: sellers.map((s) => ({ email: s.email, id: s.id, company: s.company, cookie: s.api.cookie })), emptySeller: { email: emptyEmail, cookie: empty.cookie },
    auctions: A, inviteToken: spare, reserve: RESERVE, startedAt: Date.now(),
  };
  writeFileSync(STATE, JSON.stringify(state, null, 1));
  console.log('seeded; buyer reserve', RESERVE, 'auctions', Object.keys(A).join(','));
  await pool.end();
}

// ---------------------------------------------------------------- browser helpers
async function ctxFor(browser: Browser, cookie: string | null, width: number, height = 900): Promise<BrowserContext> {
  const c = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true });
  if (cookie) {
    const [name, ...rest] = cookie.split('=');
    await c.addCookies([{ name: name!, value: rest.join('='), url: ORIGIN, secure: true, httpOnly: true, sameSite: 'Lax' }]);
  }
  await c.addInitScript(() => {
    (window as unknown as Json).__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => (window as unknown as Json).__csp.push(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile ?? ''}:${e.lineNumber}`));
  });
  return c;
}

// Runs in the page. Returns layout/contrast/truncation findings.
const auditPage = () => {
  const parse = (s: string) => { const m = s.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1]!.split(/[ ,/]+/).map(Number); return { r: p[0]!, g: p[1]!, b: p[2]!, a: p[3] ?? 1 }; };
  const over = (f: { r: number; g: number; b: number; a: number }, b: { r: number; g: number; b: number; a: number }) => ({ r: f.r * f.a + b.r * (1 - f.a), g: f.g * f.a + b.g * (1 - f.a), b: f.b * f.a + b.b * (1 - f.a), a: 1 });
  const lum = (c: { r: number; g: number; b: number }) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const bgOf = (el: Element) => {
    const stack: { r: number; g: number; b: number; a: number }[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c.a > 0) { stack.push(c); if (c.a === 1) break; } }
    let base = { r: 255, g: 255, b: 255, a: 1 };
    for (const c of stack.reverse()) base = over(c, base);
    return base;
  };
  const visible = (el: Element) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0'; };
  const out: Json = {};
  const de = document.documentElement;
  out.overflowX = de.scrollWidth - de.clientWidth;
  out.h1 = [...document.querySelectorAll('h1')].filter(visible).map((h) => h.textContent?.trim());
  out.title = document.title;
  // Playwright's own screenshot leaves empty style="" on inputs (caret hiding), so only non-empty values count.
  out.styleAttrs = [...document.querySelectorAll('[style]')].filter((e) => (e.getAttribute('style') ?? '').trim() !== '').length;
  out.hasHeader = !!document.querySelector('header') && /Dippr/.test(document.querySelector('header')!.textContent ?? '');
  out.hasFooter = !!document.querySelector('footer');
  out.hasMain = !!document.querySelector('main');
  const lowContrast: string[] = []; const small: string[] = []; const smallText: string[] = []; const clipped: string[] = []; const beyond: string[] = [];
  let tn = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set<Element>();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement; if (!el || seen.has(el) || !(n.textContent ?? '').trim() || !visible(el)) continue;
    if (el.closest('.visually-hidden')) continue;
    seen.add(el); tn += 1;
    const cs = getComputedStyle(el);
    const fg0 = parse(cs.color)!; const bg = bgOf(el); const fg = over(fg0, bg);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    const ratio = (a! + 0.05) / (b! + 0.05);
    const px = parseFloat(cs.fontSize); const bold = parseInt(cs.fontWeight, 10) >= 700;
    const need = px >= 24 || (px >= 18.66 && bold) ? 3 : 4.5;
    if (ratio < need) lowContrast.push(`${ratio.toFixed(2)}<${need} "${(n.textContent ?? '').trim().slice(0, 40)}" ${el.tagName}.${el.className}`);
    if (px < 13.5) smallText.push(`${px}px "${(n.textContent ?? '').trim().slice(0, 30)}"`);
  }
  out.textNodes = tn; out.lowContrast = lowContrast; out.smallText = smallText.slice(0, 8);
  for (const el of document.querySelectorAll('button, input:not([type=hidden]), select, textarea, nav a, a.button, summary')) {
    if (!visible(el)) continue; const r = el.getBoundingClientRect();
    const isBox = el.matches('input[type=checkbox], input[type=radio]');
    if (isBox) continue; // the label is the target
    if (r.height < 43.5) small.push(`${el.tagName.toLowerCase()} ${Math.round(r.width)}x${Math.round(r.height)} "${(el.textContent ?? (el as HTMLInputElement).name ?? '').trim().slice(0, 25)}"`);
  }
  out.smallTargets = small.slice(0, 10);
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const inScroll = !!el.parentElement?.closest('.table-scroll, details, [class*=scroll]');
    if (!el.closest('.visually-hidden') && el.scrollWidth > el.clientWidth + 1 && (cs.overflowX === 'hidden' || cs.textOverflow === 'ellipsis') && !el.matches('html, body')) clipped.push(`${el.tagName}.${String(el.className).slice(0, 40)} sw${el.scrollWidth}>cw${el.clientWidth}`);
    const r = el.getBoundingClientRect();
    if (!inScroll && !(el as HTMLElement).closest('.table-scroll') && r.right > window.innerWidth + 1 && r.width > 0) beyond.push(`${el.tagName}.${String(el.className).slice(0, 40)} right=${Math.round(r.right)}`);
  }
  out.clipped = clipped.slice(0, 8); out.beyondViewport = beyond.slice(0, 8);
  out.primaryButtons = [...document.querySelectorAll('main button, main a.button')].filter((b) => visible(b) && !b.matches('.btn-secondary, .btn-danger, :disabled')
    && getComputedStyle(b).backgroundColor === 'rgb(63, 107, 85)').length;
  out.csp = (window as unknown as Json).__csp ?? [];
  // table without wrapper
  out.tablesUnwrapped = [...document.querySelectorAll('table')].filter((t) => !t.closest('.table-scroll')).length;
  out.mainLeft = [...document.querySelectorAll('main label, main input:not([type=checkbox]):not([type=radio]), main .actions > *')].filter(visible).slice(0, 12).map((e) => Math.round(e.getBoundingClientRect().left));
  return out;
};

const pageIssues = (name: string, w: number, a: Json) => {
  const issues: string[] = [];
  if (a.overflowX > 0) issues.push(`horizontal page scroll +${a.overflowX}px`);
  if (a.h1.length !== 1) issues.push(`h1 count ${a.h1.length} ${JSON.stringify(a.h1)}`);
  if (a.styleAttrs) issues.push(`${a.styleAttrs} style attributes`);
  if (!a.hasHeader || !a.hasFooter || !a.hasMain) issues.push(`landmarks header:${a.hasHeader} footer:${a.hasFooter} main:${a.hasMain}`);
  if (a.lowContrast.length) issues.push(`low contrast: ${a.lowContrast.slice(0, 4).join(' | ')}`);
  if (a.csp.length) issues.push(`CSP violations: ${a.csp.join(' | ')}`);
  if (a.tablesUnwrapped) issues.push(`${a.tablesUnwrapped} table(s) not in .table-scroll`);
  if (a.clipped.length) issues.push(`clipped: ${a.clipped.join(' | ')}`);
  if (a.beyondViewport.length) issues.push(`beyond viewport: ${a.beyondViewport.join(' | ')}`);
  if (a.primaryButtons > 1) issues.push(`primary buttons: ${a.primaryButtons}`);
  rec(`vis.${name}@${w}`, issues.length === 0, issues.length ? issues.join('; ') : `ok h1="${a.h1[0]}" primary=${a.primaryButtons} text=${a.textNodes}`);
  if (a.smallTargets.length && w <= 768) note(`vis.${name}@${w}.small-targets`, a.smallTargets.join(' | '));
  if (a.smallText.length) note(`vis.${name}@${w}.small-text`, a.smallText.join(' | '));
};

// ---------------------------------------------------------------- shots (visual checklist)
async function shots() {
  const S = load();
  mkdirSync(SHOTS, { recursive: true });
  const A = S.auctions;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const personas: { who: string; cookie: string | null; pages: [string, string, string?][] }[] = [
    { who: 'anon', cookie: null, pages: [['login', '/login'], ['signup', '/signup'], ['invite', `/invite/${S.inviteToken}`], ['invite-invalid', '/invite/not-a-real-token-0000000000000000'], ['notfound', '/no/such/page']] },
    { who: 'buyer', cookie: S.buyer.cookie, pages: [
      ['home', '/buyer'], ['create', '/buyer/auctions/new'], ['live', `/buyer/auctions/${A.live}/live`], ['upcoming', `/buyer/auctions/${A.upcoming}/live`],
      ['result-awarded', `/buyer/auctions/${A.won}/result`], ['result-overridden', `/buyer/auctions/${A.over}/result`], ['result-nowinner', `/buyer/auctions/${A.nobid}/result`],
      ['result-reserve', `/buyer/auctions/${A.reserve}/result`], ['result-cancelled', `/buyer/auctions/${A.cancel}/result`], ['live-cancelled', `/buyer/auctions/${A.cancel}/live`],
    ] },
    { who: 'buyer-empty', cookie: S.buyer2.cookie, pages: [['home', '/buyer']] },
    { who: 'seller', cookie: S.sellers[0]!.cookie, pages: [
      ['home', '/seller'], ['live', `/seller/auctions/${A.live}/live`], ['upcoming', `/seller/auctions/${A.upcoming}/live`], ['result-overridden', `/seller/auctions/${A.over}/result`],
      ['result-awarded', `/seller/auctions/${A.won}/result`], ['result-nowinner', `/seller/auctions/${A.nobid}/result`], ['result-reserve', `/seller/auctions/${A.reserve}/result`],
      ['result-cancelled', `/seller/auctions/${A.cancel}/result`], ['profile', `/seller/profile/${S.buyer.id}`],
    ] },
    { who: 'seller-b', cookie: S.sellers[1]!.cookie, pages: [['live-rank1', `/seller/auctions/${A.live}/live`], ['result-won', `/seller/auctions/${A.won}/result`]] },
    { who: 'seller-c', cookie: S.sellers[2]!.cookie, pages: [['live-rank3', `/seller/auctions/${A.live}/live`], ['result-notwon', `/seller/auctions/${A.won}/result`]] },
    { who: 'seller-pending', cookie: S.sellers[3]!.cookie, pages: [['home', '/seller'], ['live', `/seller/auctions/${A.live}/live`]] },
    { who: 'seller-rejected', cookie: S.sellers[4]!.cookie, pages: [['home', '/seller']] },
    { who: 'seller-empty', cookie: S.emptySeller.cookie, pages: [['home', '/seller']] },
  ];
  for (const w of WIDTHS) {
    for (const p of personas) {
      const ctx = await ctxFor(browser, p.cookie, w);
      for (const [name, path] of p.pages) {
        const page = await ctx.newPage();
        const errs: string[] = [];
        page.on('console', (m) => { if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) errs.push(m.text().slice(0, 160)); });
        page.on('pageerror', (e) => errs.push(`pageerror ${String(e).slice(0, 120)}`));
        await page.goto(`${ORIGIN}${path}`, { waitUntil: 'load' });
        await page.waitForLoadState('networkidle').catch(() => undefined);
        await sleep(700);
        const a = (await page.evaluate(auditPage)) as Json;
        if (errs.length) a.csp = [...a.csp, ...errs.filter((e) => /Content Security|pageerror/i.test(e))];
        const file = `${p.who}-${name}-${w}`;
        await page.screenshot({ path: `${SHOTS}/${file}.png`, fullPage: true });
        pageIssues(`${p.who}.${name}`, w, a);
        const other = errs.filter((e) => !/Content Security|pageerror/i.test(e) && !/status of (40[134]|409)/.test(e));
        if (other.length) note(`console.${p.who}.${name}@${w}`, other.join(' | '));
        await page.close();
      }
      await ctx.close();
    }
  }
  await browser.close();
}

// ---------------------------------------------------------------- extra states: errors, forms, panels
async function states() {
  const S = load();
  mkdirSync(SHOTS, { recursive: true });
  const A = S.auctions;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  for (const w of WIDTHS) {
    // login error
    let ctx = await ctxFor(browser, null, w);
    let page = await ctx.newPage();
    await page.goto(`${ORIGIN}/login`);
    await page.getByLabel('Email').fill('nobody@example.com');
    await page.getByLabel('Password').fill('wrong-password-123');
    await page.getByRole('button', { name: 'Log in' }).click();
    await sleep(900);
    await page.screenshot({ path: `${SHOTS}/anon-login-error-${w}.png`, fullPage: true });
    pageIssues('anon.login-error', w, (await page.evaluate(auditPage)) as Json);
    // signup validation error
    await page.goto(`${ORIGIN}/signup`);
    await page.getByLabel('Email').fill('not-an-email');
    await page.getByLabel('Password').fill('short');
    await page.getByRole('button', { name: /create account|sign up/i }).first().click();
    await sleep(700);
    await page.screenshot({ path: `${SHOTS}/anon-signup-error-${w}.png`, fullPage: true });
    pageIssues('anon.signup-error', w, (await page.evaluate(auditPage)) as Json);
    // invite: choose create account
    await page.goto(`${ORIGIN}/invite/${S.inviteToken}`);
    await sleep(700);
    const create = page.getByRole('link', { name: /create account/i }).or(page.getByRole('button', { name: /create account/i }));
    if (await create.count()) { await create.first().click(); await sleep(600); }
    await page.screenshot({ path: `${SHOTS}/anon-invite-form-${w}.png`, fullPage: true });
    pageIssues('anon.invite-form', w, (await page.evaluate(auditPage)) as Json);
    await ctx.close();
    // buyer: create form with validation errors, invite panel open on the draft
    ctx = await ctxFor(browser, S.buyer.cookie, w);
    page = await ctx.newPage();
    await page.goto(`${ORIGIN}/buyer/auctions/new`);
    await page.getByRole('button', { name: /save draft|create/i }).first().click().catch(() => undefined);
    await sleep(700);
    await page.screenshot({ path: `${SHOTS}/buyer-create-errors-${w}.png`, fullPage: true });
    pageIssues('buyer.create-errors', w, (await page.evaluate(auditPage)) as Json);
    await page.goto(`${ORIGIN}/buyer`);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    const section = page.locator('section.auction-card', { has: page.getByRole('heading', { level: 2, name: /Aluminium ingots/ }) });
    const sum = section.locator('details > summary').first();
    if (await sum.count()) { await sum.click(); await sleep(900); }
    await section.screenshot({ path: `${SHOTS}/buyer-invite-panel-card-${w}.png` });
    await page.screenshot({ path: `${SHOTS}/buyer-invite-panel-${w}.png`, fullPage: true });
    pageIssues('buyer.invite-panel-open', w, (await page.evaluate(auditPage)) as Json);
    // live buyer: approvals panel and cancel
    await page.goto(`${ORIGIN}/buyer/auctions/${A.live}/live`);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await sleep(900);
    await ctx.close();
    // seller: bid confirm dialog (unusual amount) on the live room
    ctx = await ctxFor(browser, S.sellers[2]!.cookie, w);
    page = await ctx.newPage();
    await page.goto(`${ORIGIN}/seller/auctions/${A.live}/live`);
    await page.locator('#bid-amount').waitFor({ timeout: 15000 });
    await sleep(800);
    await page.locator('#bid-amount').fill('abc');
    await page.getByRole('button', { name: /place bid/i }).click();
    await sleep(500);
    await page.screenshot({ path: `${SHOTS}/seller-live-bid-error-${w}.png`, fullPage: true });
    pageIssues('seller.live-bid-error', w, (await page.evaluate(auditPage)) as Json);
    await page.locator('#bid-amount').fill('50.00');
    await page.getByRole('button', { name: /place bid/i }).click();
    await sleep(900);
    await page.screenshot({ path: `${SHOTS}/seller-live-bid-confirm-${w}.png`, fullPage: true });
    pageIssues('seller.live-bid-confirm', w, (await page.evaluate(auditPage)) as Json);
    await ctx.close();
  }
  await browser.close();
}

if (import.meta.main) {
  const mode = process.argv[2] ?? '';
  const modes: Record<string, () => Promise<void>> = { seed, shots, states };
  if (!modes[mode]) { console.log('modes: seed | shots | states (flow, keyboard, leaks are in u09-flow.ts)'); process.exit(2); }
  await modes[mode]!().catch((e) => { console.error('HARNESS ERROR', String((e as Error).stack ?? e).slice(0, 900)); failures += 1; });
  console.log(`DONE ${mode} failures=${failures}`);
  process.exit(failures ? 1 : 0);
}
export { failures, ORIGIN, BACKEND, STATE, SHOTS, Api, load, ctxFor, auditPage, pageIssues, rec, note, sleep, openSocket, bidOn, must };
export type { State };
