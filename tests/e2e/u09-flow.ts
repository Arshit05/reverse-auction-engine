/// <reference lib="dom" />
// U09 (tester): live bidding flow in the browser, keyboard-only pass, and leak checks, against the u09 scratch server.
//   SCRATCH_DB=u09_scratch U09_STATE=... node --env-file=.env tests/e2e/scratch-db.ts run tests/e2e/u09-flow.ts flow|keyboard|leaks
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium, type Page } from '@playwright/test';
import pg from 'pg';
import { Api, auditPage, BACKEND, ctxFor, load, must, note, ORIGIN, pageIssues, rec, SHOTS, sleep, STATE, failures, type State } from './u09-ui.ts';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const text = (p: Page) => p.evaluate(() => document.body.innerText);
const waitText = (p: Page, re: RegExp, ms = 15000) =>
  p.waitForFunction((src) => new RegExp(src, 'i').test(document.body.innerText), re.source, { timeout: ms }).then(() => true, () => false);

async function apiFor(S: State, who: 'buyer' | number) {
  // Fresh login: /claim and /login regenerate sessions (SEC-085), so cookies saved earlier may be stale.
  const a = new Api();
  const email = who === 'buyer' ? S.buyer.email : S.sellers[who]!.email;
  must(await a.call('POST', '/login', { email, password: S.password }), [200], 'login ' + email);
  return a;
}

// ---------------------------------------------------------------- live bidding flow
export async function flow() {
  const S = load();
  mkdirSync(SHOTS, { recursive: true });
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const buyer = await apiFor(S, 'buyer');
  const s1 = await apiFor(S, 0);
  const s2 = await apiFor(S, 1);
  const now = new Date(String((await pool.query('SELECT clock_timestamp() AS t')).rows[0].t));
  const startMs = now.getTime() + 70_000;
  const r = await buyer.call('POST', '/auctions', {
    product: 'Flow test: stainless bolts', qty: 250, unit: 'kg', deliveryTerms: 'Delivered to plant', ceiling: '1000.00', reserve: S.reserve, step: '1.00',
    startAt: new Date(startMs).toISOString(), durationMin: 4,
  });
  must(r, [201], 'create flow');
  const id = String(r.body!.id);
  const tokens: string[] = [];
  for (let i = 0; i < 3; i += 1) tokens.push(String((await buyer.call('POST', `/auctions/${id}/invites`, {})).body!.url).split('/invite/')[1]!);
  const claim = (api: Api, tok: string, i: number) => api.call('POST', `/invites/${tok}/claim`, { consent: true, profile: { companyName: S.sellers[i]!.company, gstin: `27ABCDE${1100 + i}F1Z5`, contactName: `Contact ${i + 1}`, contactPhone: `+9198765001${i}0` } });
  const c1 = await claim(s1, tokens[0]!, 0); const c2 = await claim(s2, tokens[1]!, 1);
  const s3 = await apiFor(S, 2); const c3 = await claim(s3, tokens[2]!, 2);
  rec('flow.invites-claimed', [c1, c2, c3].every((x) => x.status === 200), [c1.status, c2.status, c3.status]);
  // /claim regenerates the session (SEC-085), so the cookies saved by the seed are stale: keep the new ones for every later run.
  S.sellers[0]!.cookie = s1.cookie; S.sellers[1]!.cookie = s2.cookie; S.sellers[2]!.cookie = s3.cookie;
  writeFileSync(STATE, JSON.stringify(S, null, 1));
  must(await buyer.call('POST', `/auctions/${id}/publish`, {}), [204, 200], 'publish flow');
  for (const a of [s1, s2, s3]) must(await a.call('POST', `/auctions/${id}/accept-rules`, { tcVersion: 'v0-placeholder' }), [204, 200], 'rules');

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const mk = async (cookie: string, w = 1280) => { const c = await ctxFor(browser, cookie, w, 1000); const p = await c.newPage(); p.on('pageerror', (e) => rec('flow.pageerror', false, String(e).slice(0, 200))); return p; };
  const pb = await mk(S.buyer.cookie); const p1 = await mk(S.sellers[0]!.cookie); const p2 = await mk(S.sellers[1]!.cookie); const p3 = await mk(S.sellers[2]!.cookie, 390);
  await pb.goto(`${ORIGIN}/buyer/auctions/${id}/live`);
  await p1.goto(`${ORIGIN}/seller/auctions/${id}/live`);
  await p2.goto(`${ORIGIN}/seller/auctions/${id}/live`);
  await p3.goto(`${ORIGIN}/seller/auctions/${id}/live`);
  rec('flow.scheduled-shows-starts-in', (await waitText(p1, /Starts in/)) && (await waitText(pb, /Starts in/)) && (await waitText(p3, /Starts in/)), (await text(p1)).replace(/\s+/g, ' ').slice(0, 200));
  await pb.screenshot({ path: `${SHOTS}/flow-buyer-1-scheduled.png`, fullPage: true });
  await p3.screenshot({ path: `${SHOTS}/flow-seller-1-scheduled-390.png`, fullPage: true });
  // becomes live without reload
  rec('flow.goes-live-without-reload', await waitText(p1, /Time left/, 120_000) && await waitText(pb, /Time left/) && await waitText(p3, /Time left/), '');
  const t1 = (await p1.locator('.countdown__value').first().innerText()).trim();
  await sleep(2200);
  const t2 = (await p1.locator('.countdown__value').first().innerText()).trim();
  rec('flow.countdown-ticks', t1 !== t2, { t1, t2 });

  const bidUi = async (p: Page, amount: string) => {
    await p.locator('#bid-amount').fill(amount);
    await p.getByRole('button', { name: 'Place bid' }).click();
  };
  // bid 1: seller 1 at 700
  await bidUi(p1, '700.00');
  rec('flow.bid-accepted-seller1', await waitText(p1, /Bid accepted: .*700/), (await text(p1)).replace(/\s+/g, ' ').slice(0, 300));
  rec('flow.seller1-rank1', await waitText(p1, /Your rank[\s\S]{0,40}1/) && (await waitText(p1, /You hold the lowest price/)), '');
  rec('flow.buyer-sees-l1-700', await waitText(pb, /700\.00/), '');
  await p1.screenshot({ path: `${SHOTS}/flow-seller1-2-bid-accepted.png`, fullPage: true });
  // bid 2: seller 2 at 650 -> seller1 outbid
  await bidUi(p2, '650.00');
  rec('flow.bid-accepted-seller2', await waitText(p2, /Bid accepted: .*650/), '');
  rec('flow.seller1-outbid-notice', await waitText(p1, /You have been outbid\. Your rank is 2\./), (await text(p1)).replace(/\s+/g, ' ').slice(0, 300));
  rec('flow.seller3-sees-l1-650-rank-unranked-or-3', await waitText(p3, /650\.00/), '');
  await p1.screenshot({ path: `${SHOTS}/flow-seller1-3-outbid.png`, fullPage: true });
  await pb.screenshot({ path: `${SHOTS}/flow-buyer-2-bids.png`, fullPage: true });
  await p3.screenshot({ path: `${SHOTS}/flow-seller3-2-390.png`, fullPage: true });
  // leaks during the live flow: seller pages must not show reserve or other companies
  const sellerTxt = await text(p1);
  rec('flow.seller-page-no-reserve-no-others', !new RegExp(`reserve|${S.reserve.replace('.', '\\.')}|871|${S.sellers[1]!.company}|${S.sellers[2]!.company}`, 'i').test(sellerTxt), sellerTxt.replace(/\s+/g, ' ').slice(0, 200));

  // closing soon: duration 4 min => last 2 minutes from start+2min
  const closingAt = startMs + 120_000;
  while (Date.now() < closingAt + 3000) await sleep(500);
  rec('flow.closing-soon-flag-seller', await waitText(p1, /Closing soon/, 8000), '');
  rec('flow.closing-soon-flag-buyer', await waitText(pb, /Closing soon/, 8000), '');
  for (const [p, n] of [[pb, 'buyer'], [p1, 'seller1'], [p3, 'seller3']] as [Page, string][]) {
    await p.screenshot({ path: `${SHOTS}/flow-${n}-3-closing.png`, fullPage: true });
    pageIssues(`flow.${n}-closing`, p === p3 ? 390 : 1280, (await p.evaluate(auditPage)) as Json);
  }
  // anti-sniping: new L1 in the closing window extends the end
  await bidUi(p1, '640.00');
  rec('flow.snipe-bid-accepted', await waitText(p1, /Bid accepted: .*640/), '');
  rec('flow.time-extended-notice', await waitText(p1, /Time extended 1 time/, 8000) && await waitText(pb, /Time extended 1 time/, 8000), (await text(pb)).replace(/\s+/g, ' ').slice(0, 200));
  await pb.screenshot({ path: `${SHOTS}/flow-buyer-4-extended.png`, fullPage: true });
  // wait for close
  const st = async () => String((await pool.query('SELECT state FROM auctions WHERE id = $1', [id])).rows[0].state);
  for (let i = 0; i < 400 && !['awarded', 'closed_no_winner'].includes(await st()); i += 1) await sleep(1000);
  rec('flow.auction-awarded', (await st()) === 'awarded', await st());
  rec('flow.seller-sees-closed', await waitText(p1, /no longer open for bids|Closed|Awarded/, 15000), '');
  rec('flow.seller1-final-rank-1', await waitText(p1, /final rank:? ?1/, 10000), (await text(p1)).replace(/\s+/g, ' ').slice(0, 300));
  rec('flow.seller2-final-rank-2', await waitText(p2, /final rank:? ?2/, 10000), (await text(p2)).replace(/\s+/g, ' ').slice(0, 300));
  await p1.screenshot({ path: `${SHOTS}/flow-seller1-4-closed.png`, fullPage: true });
  await pb.screenshot({ path: `${SHOTS}/flow-buyer-5-closed.png`, fullPage: true });
  await sleep(1200);
  for (const [p, path, expect, n] of [[pb, `/buyer/auctions/${id}/result`, /Awarded|awarded/, 'buyer'], [p1, `/seller/auctions/${id}/result`, /You won this auction/, 'seller1'], [p2, `/seller/auctions/${id}/result`, /final rank: 2|Your final rank/, 'seller2']] as [Page, string, RegExp, string][]) {
    await p.goto(`${ORIGIN}${path}`);
    rec(`flow.result-${n}`, await waitText(p, expect, 12000), (await text(p)).replace(/\s+/g, ' ').slice(0, 260));
    await p.screenshot({ path: `${SHOTS}/flow-${n}-6-result.png`, fullPage: true });
    pageIssues(`flow.result-${n}`, 1280, (await p.evaluate(auditPage)) as Json);
  }
  const t = await text(p2);
  rec('flow.seller2-result-no-price-no-others', !new RegExp(`640|650|700|reserve|${S.sellers[0]!.company}|${S.sellers[2]!.company}`, 'i').test(t), t.replace(/\s+/g, ' ').slice(0, 260));
  await browser.close();
  await pool.end();
}

// ---------------------------------------------------------------- keyboard-only
type Stop = { tag: string; name: string; type: string; top: number; left: number; ring: string; visibleRing: boolean };
const stopOf = (): Stop => {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return { tag: 'BODY', name: '', type: '', top: 0, left: 0, ring: '', visibleRing: false };
  const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
  const labelled = (el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2;
  // radios inside choice cards show the ring on the card via :focus-within
  const card = el.closest('.choice-card');
  const cardCs = card ? getComputedStyle(card) : null;
  const cardRing = !!cardCs && cardCs.outlineStyle !== 'none' && parseFloat(cardCs.outlineWidth) >= 2;
  const shadow = cs.boxShadow !== 'none';
  return { tag: el.tagName, name: labelled, type: (el as HTMLInputElement).type ?? '', top: Math.round(r.top + scrollY), left: Math.round(r.left), ring: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}${card ? ' | card ' + cardCs!.outlineStyle + ' ' + cardCs!.outlineWidth : ''}`, visibleRing: outline || cardRing || shadow };
};
async function tabThrough(p: Page, name: string, max = 40, stopWhen?: (s: Stop) => boolean) {
  const stops: Stop[] = [];
  for (let i = 0; i < max; i += 1) {
    await p.keyboard.press('Tab');
    const s = (await p.evaluate(stopOf)) as Stop;
    if (s.tag === 'BODY') break;
    stops.push(s);
    if (stopWhen?.(s)) break;
  }
  const noRing = stops.filter((s) => !s.visibleRing);
  rec(`kbd.${name}.focus-ring-visible-on-every-stop`, noRing.length === 0 && stops.length > 0, noRing.length ? noRing.map((s) => `${s.tag} ${s.name} [${s.ring}]`).join(' | ') : `${stops.length} stops, e.g. ${stops[1]?.ring}`);
  // order: rows must not jump back up the page by more than 8px
  const back = stops.filter((s, i) => i > 0 && s.top < stops[i - 1]!.top - 8);
  rec(`kbd.${name}.order-matches-visual`, back.length === 0, back.map((s) => `${s.name}@${s.top}`).join(' | '));
  note(`kbd.${name}.stops`, stops.map((s) => `${s.tag.toLowerCase()}${s.type ? ':' + s.type : ''}[${s.name}]`).join(' > '));
  return stops;
}

export async function keyboard() {
  const S = load();
  mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  for (const w of [1280, 390]) {
    // login by keyboard only
    let ctx = await ctxFor(browser, null, w); let p = await ctx.newPage();
    await p.goto(`${ORIGIN}/login`);
    await p.waitForLoadState('networkidle');
    await tabThrough(p, `login@${w}`, 30, (s) => s.tag === 'BUTTON' && /log in/i.test(s.name));
    await p.goto(`${ORIGIN}/login`);
    await p.keyboard.press('Tab');
    const first = (await p.evaluate(stopOf)) as Stop;
    note('kbd.login.first-stop', `${first.tag} ${first.name} (skip link expected? ${/skip/i.test(first.name)})`);
    // go to email field directly by tabbing until INPUT
    for (let i = 0; i < 12; i += 1) { const s = (await p.evaluate(stopOf)) as Stop; if (s.tag === 'INPUT') break; await p.keyboard.press('Tab'); }
    await p.keyboard.type(S.buyer.email);
    await p.keyboard.press('Tab');
    await p.keyboard.type(S.password);
    await p.screenshot({ path: `${SHOTS}/kbd-login-filled-${w}.png` });
    await p.keyboard.press('Enter');
    rec(`kbd.login-by-keyboard-lands-on-buyer-home@${w}`, await p.waitForURL(/\/buyer$/, { timeout: 10000 }).then(() => true, () => false), p.url());
    // buyer home
    await p.waitForLoadState('networkidle');
    await sleep(500);
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await p.goto(`${ORIGIN}/buyer`);
    await p.waitForLoadState('networkidle');
    await sleep(600);
    const stops = await tabThrough(p, `buyer-home@${w}`, 80);
    rec(`kbd.buyer-home.reaches-create-auction@${w}`, stops.some((s) => /create auction/i.test(s.name)), '');
    rec(`kbd.buyer-home.reaches-card-actions@${w}`, stops.some((s) => /manage suppliers|open live room|view result|publish/i.test(s.name)), '');
    await ctx.close();
    // sign-up by keyboard (role radios with arrow keys)
    ctx = await ctxFor(browser, null, w); p = await ctx.newPage();
    await p.goto(`${ORIGIN}/signup`);
    await p.waitForLoadState('networkidle');
    await tabThrough(p, `signup@${w}`, 30, (s) => s.tag === 'BUTTON' && /create|sign/i.test(s.name));
    await p.goto(`${ORIGIN}/signup`);
    for (let i = 0; i < 12; i += 1) { await p.keyboard.press('Tab'); const s = (await p.evaluate(stopOf)) as Stop; if (s.type === 'radio') break; }
    const before = await p.evaluate(() => (document.querySelector('input[type=radio]:checked') as HTMLInputElement | null)?.value);
    await p.keyboard.press('ArrowDown'); // two radios: one arrow moves to the other card
    const after = await p.evaluate(() => (document.querySelector('input[type=radio]:checked') as HTMLInputElement | null)?.value);
    rec(`kbd.signup-role-changes-with-arrow-keys@${w}`, before !== after, { before, after });
    await p.screenshot({ path: `${SHOTS}/kbd-signup-focus-${w}.png`, fullPage: true });
    await ctx.close();
  }
  // invite panel on a draft with invites, keyboard only
  for (const w of [1280, 390]) {
    const ctx = await ctxFor(browser, S.buyer.cookie, w); const p = await ctx.newPage();
    await p.goto(`${ORIGIN}/buyer`);
    await p.waitForLoadState('networkidle');
    await sleep(600);
    // tab to the summary of the Aluminium ingots card and open it with Enter
    let reached = false;
    for (let i = 0; i < 120; i += 1) {
      await p.keyboard.press('Tab');
      const info = await p.evaluate(() => { const e = document.activeElement as HTMLElement; return { tag: e.tagName, inCard: e.closest('section.auction-card')?.querySelector('h2')?.textContent ?? '' }; });
      if (info.tag === 'SUMMARY' && /Aluminium/.test(info.inCard)) { reached = true; break; }
    }
    rec(`kbd.invite-panel-summary-reachable@${w}`, reached, '');
    if (reached) {
      const ring = (await p.evaluate(stopOf)) as Stop;
      rec(`kbd.invite-panel-summary-focus-visible@${w}`, ring.visibleRing, ring.ring);
      await p.keyboard.press('Enter');
      await sleep(900);
      const open = await p.evaluate(() => (document.activeElement as HTMLElement).closest('details')?.open);
      rec(`kbd.invite-panel-opens-with-enter@${w}`, open === true, open);
      const stops = await tabThrough(p, `invite-panel@${w}`, 12);
      rec(`kbd.invite-panel-reaches-controls@${w}`, stops.some((s) => /input|button/i.test(s.tag)), stops.map((s) => `${s.tag}:${s.name}`).join(' > '));
      await p.screenshot({ path: `${SHOTS}/kbd-invite-panel-${w}.png`, fullPage: true });
      // create a new link by keyboard: focus label input then Enter
      const label = p.locator('details[open] input').first();
      if (await label.count()) {
        await label.focus();
        await p.keyboard.type('Keyboard Test Traders');
        await p.keyboard.press('Tab'); // the label input is not in a form, so Enter in it does nothing (same as before the redesign)
        await p.keyboard.press('Enter');
        rec(`kbd.invite-panel-create-link-with-enter@${w}`, await waitText(p, /Keyboard Test Traders/, 8000), '');
      }
    }
    await ctx.close();
  }
  await browser.close();
}

// ---------------------------------------------------------------- leaks (seller views, invite page)
export async function leaks() {
  const S = load();
  const A = S.auctions;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const reserveRe = new RegExp(`${S.reserve.replace('.', '\\.')}|87143|\\breserve\\b(?! not met\\))`, 'gi'); // the seed titles one auction "(reserve not met)"
  const others = (i: number) => S.sellers.filter((_, j) => j !== i).map((s) => s.company);
  const pages = (i: number): string[] => [
    '/seller', `/seller/auctions/${A.live}/live`, `/seller/auctions/${A.upcoming}/live`, `/seller/auctions/${A.won}/result`, `/seller/auctions/${A.over}/result`,
    `/seller/auctions/${A.nobid}/result`, `/seller/auctions/${A.reserve}/result`, `/seller/auctions/${A.cancel}/result`, `/seller/profile/${S.buyer.id}`,
  ].slice(0, i >= 0 ? 9 : 0);
  for (const [i, sel] of S.sellers.slice(0, 4).entries()) {
    const ctx = await ctxFor(browser, sel.cookie, 1280);
    const bodies: string[] = [];
    ctx.on('response', async (r) => { if (/\/api\//.test(r.url())) { try { bodies.push(`${r.url()} ${await r.text()}`); } catch { /* */ } } });
    const p = await ctx.newPage();
    const texts: string[] = [];
    for (const path of pages(i)) {
      await p.goto(`${ORIGIN}${path}`); await p.waitForLoadState('networkidle').catch(() => undefined); await sleep(500);
      texts.push(`${path}\n${await text(p)}`);
    }
    const all = texts.join('\n');
    const hit = [...all.matchAll(reserveRe)].map((m) => m[0]);
    // the word "reserve" legitimately appears nowhere on seller pages per U07 note
    rec(`leak.seller${i + 1}.dom-no-reserve`, hit.length === 0, hit.slice(0, 5));
    const otherHit = others(i).filter((c) => all.includes(c));
    rec(`leak.seller${i + 1}.dom-no-other-seller-names`, otherHit.length === 0, otherHit);
    const apiAll = bodies.join('\n');
    const apiHit = [...apiAll.matchAll(new RegExp(`"reserve[A-Za-z]*"|87143|871\\.43|ceilingPaise.{0,3}0`, 'gi'))].map((m) => m[0]);
    const apiOther = others(i).filter((c) => apiAll.includes(c));
    // sellers legitimately receive ceiling; reserve must not appear
    rec(`leak.seller${i + 1}.api-bodies-no-reserve`, !/"reserve|87143|871\.43/i.test(apiAll), apiHit.slice(0, 5));
    rec(`leak.seller${i + 1}.api-bodies-no-other-sellers`, apiOther.length === 0, apiOther);
    note(`leak.seller${i + 1}.scanned`, `${texts.length} pages, ${bodies.length} api bodies, ${apiAll.length} bytes`);
    await ctx.close();
  }
  // seller never sees the buyer's cancel/override of other sellers: result page of a lost auction shows no winner identity
  const ctx = await ctxFor(browser, S.sellers[2]!.cookie, 1280);
  const p = await ctx.newPage();
  await p.goto(`${ORIGIN}/seller/auctions/${A.won}/result`);
  await sleep(1500);
  const t = await text(p);
  rec('leak.seller3-lost-result-no-winner-identity-or-prices', !new RegExp(`${S.sellers[0]!.company}|${S.sellers[1]!.company}|560|600|700`, 'i').test(t), t.replace(/\s+/g, ' ').slice(0, 260));
  await ctx.close();
  // invite page: only allowed fields, unauthenticated
  const raw = await (await fetch(`${BACKEND}/api/invites/${S.inviteToken}`, { headers: { Origin: ORIGIN, 'X-Forwarded-Proto': 'https' } })).json() as Json;
  rec('leak.invite-api-keys-exact', JSON.stringify(Object.keys(raw).sort()) === JSON.stringify(['buyerName', 'buyerSelfRegistered', 'expiresAt', 'product', 'qty', 'startAt', 'unit']), Object.keys(raw));
  rec('leak.invite-api-no-reserve-ceiling-email', !/reserve|ceiling|step|@example|password|id"/i.test(JSON.stringify(raw)), JSON.stringify(raw).slice(0, 300));
  const ictx = await ctxFor(browser, null, 1280);
  const ip = await ictx.newPage();
  await ip.goto(`${ORIGIN}/invite/${S.inviteToken}`);
  await sleep(1200);
  const it = await text(ip);
  rec('leak.invite-page-no-reserve-ceiling-email', !/reserve|1,?000\.00|871|@example\.com|u09\./i.test(it), it.replace(/\s+/g, ' ').slice(0, 400));
  rec('leak.invite-page-shows-buyer-product-qty', /Kestrel Metals/.test(it) && /Aluminium ingots/.test(it) && /100\s+kg/.test(it), '');
  await ictx.close();
  await browser.close();
}

// Positive control: proves the violation listener and the strict policy would catch an inline style or external asset.
export async function csp() {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await ctxFor(browser, null, 1280);
  const p = await ctx.newPage();
  await p.goto(`${ORIGIN}/login`);
  const before = (await p.evaluate(() => (window as unknown as Json).__csp)) as string[];
  await p.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<p id="c1" style="color:red">x</p><style id="c2">p{color:blue}</style>'); const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'https://example.invalid/x.css'; document.head.append(l); });
  await sleep(800);
  const after = (await p.evaluate(() => (window as unknown as Json).__csp)) as string[];
  rec('csp.control-clean-before', before.length === 0, before);
  rec('csp.control-detects-inline-style-and-external-css', after.some((v) => /style-src/.test(v)), after);
  const hdrs = (await p.request.get(`${ORIGIN}/login`, { ignoreHTTPSErrors: true })).headersArray().filter((h) => /content-security-policy/i.test(h.name));
  note('csp.served-headers', hdrs.map((h) => h.value));
  await browser.close();
}

if (import.meta.main) {
  const mode = process.argv[2] ?? '';
  const modes: Record<string, () => Promise<void>> = { flow, keyboard, leaks, csp };
  if (!modes[mode]) { console.log('modes: flow | keyboard | leaks | csp'); process.exit(2); }
  let bad = 0;
  await modes[mode]!().catch((e) => { console.error('HARNESS ERROR', String((e as Error).stack ?? e).slice(0, 900)); bad += 1; });
  console.log(`DONE ${mode} failures=${failures + bad}`);
  process.exit(failures + bad ? 1 : 0);
}
