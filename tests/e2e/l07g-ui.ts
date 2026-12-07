/// <reference lib="dom" />
// L07G browser gate (tester): DEMO_WALKTHROUGH Part 8 (runs A and B), cancel notices, socket reconnect,
// keyboard use, layout checks and screenshots at 1280, 768 and 390 px. Headless Edge, production build,
// scratch database only. The 25-minute waits are replaced by moving start_at (setStart).
//   SCRATCH_DB=l07g_demo node --env-file=.env tests/e2e/scratch-db.ts run tests/e2e/l07g-ui.ts <certDir> <shotsDir>
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Locator, type Page } from '@playwright/test';
import {
  ask, buyer, cutSockets, failures, note, ORIGIN, pool, rec, restoreSockets, seller, setStart, sleep,
  startProxy, startServer, stateOf, stopAll, stopServer, waitState,
} from './l07g-lib.ts';

const certDir = process.argv[2] ?? '';
const SHOTS = process.argv[3] ?? 'shots';
const LOG = join(certDir, '..', 'l07g-ui-server.log');
const PRODUCT = 'Copper wire 2.5mm';
const issues: string[] = [];
let browser: Browser;

function demoCycle(): Map<string, string> {
  const r = spawnSync(process.execPath, ['scripts/demo-cycle.ts', '--listed', '--start-in', '25'], {
    env: { ...process.env, APP_ORIGIN: ORIGIN, NODE_ENV: 'development' }, encoding: 'utf8',
  });
  rec('part8.demo-cycle-listed-runs', r.status === 0 && /Draft LISTED auction/.test(r.stdout), r.stderr.slice(0, 200));
  const out = new Map<string, string>(); // passwords stay in memory, never printed
  for (const m of r.stdout.matchAll(/^(?:Buyer|Seller \d)\s+(\S+)\s+([A-Za-z0-9_-]{20,})\s/gm)) out.set(m[1]!, m[2]!);
  return out;
}

interface Who { name: string; page: Page; sockets: number; api: string[] }
async function open(name: string, width: number): Promise<Who> {
  const ctx = await browser.newContext({ viewport: { width, height: width < 500 ? 844 : 900 }, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const who: Who = { name, page, sockets: 0, api: [] };
  page.on('websocket', () => { who.sockets += 1; });
  page.on('request', (q) => { if (q.url().includes('/api/')) who.api.push(new URL(q.url()).pathname); });
  page.on('console', (m) => { if (m.type() === 'error' && !/401|WebSocket|Failed to load resource/.test(m.text())) issues.push(`${name}: ${m.text().slice(0, 160)}`); });
  page.on('pageerror', (e) => issues.push(`${name}: pageerror ${e.message.slice(0, 160)}`));
  page.on('dialog', (d) => { issues.push(`${name}: unexpected dialog`); void d.dismiss(); });
  return who;
}
async function login(w: Who, email: string, password: string) {
  await w.page.goto(`${ORIGIN}/login`);
  await w.page.getByLabel('Email').fill(email);
  await w.page.getByLabel('Password').first().fill(password);
  await w.page.getByLabel('Password').first().press('Enter');
  await w.page.getByRole('button', { name: 'Log out' }).waitFor();
}
const body = (p: Page) => p.locator('body').innerText();
const sees = (p: Page | Locator, text: string | RegExp, ms = 6000) =>
  p.getByText(text).first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const check = async (id: string, p: Page | Locator, text: string | RegExp, ms?: number) => {
  const ok = await sees(p, text, ms);
  rec(id, ok, ok ? '' : `not seen: ${text}; page: ${(await ('goto' in p ? body(p) : p.innerText())).replace(/\s+/g, ' ').slice(0, 300)}`);
};
const bell = (p: Page) => p.getByRole('button', { name: /^Notifications, \d+ unread$/ });
const unread = async (p: Page) => Number((await bell(p).getAttribute('aria-label'))!.match(/\d+/)![0]);
async function waitUnread(p: Page, n: number, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await bell(p).count()) === 1 && (await unread(p)) === n) return true;
    await sleep(100);
  }
  return false;
}

/** Keyboard only: Tab until the element has focus. Returns the number of presses, or -1. */
async function tabTo(p: Page, target: Locator, max = 80): Promise<number> {
  for (let i = 1; i <= max; i += 1) {
    await p.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement, undefined, { timeout: 2000 }).catch(() => false)) return i;
  }
  return -1;
}
async function press(w: Who, id: string, target: Locator, key = 'Enter') {
  await target.waitFor({ timeout: 6000 });
  await target.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const n = await tabTo(w.page, target);
  // The ring may be drawn on the surrounding choice card (:focus-within).
  const ring = n < 0 ? false : await target.evaluate((el) => [el, el.closest('.choice-card')].some((node) => {
    if (!node) return false;
    const s = getComputedStyle(node);
    return (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none';
  }));
  rec(`kbd.${id}`, n > 0 && ring, n < 0 ? 'not reachable by Tab' : `reached in ${n} tabs, focus ring ${ring}`);
  if (n > 0) await w.page.keyboard.press(key);
  else await target.click();
}
const focused = (p: Page) => p.evaluate(() => {
  const el = document.activeElement;
  return el ? `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 60)}"` : 'none';
});

async function audit(p: Page, id: string) {
  const r = await p.evaluate(() => {
    const doc = document.documentElement;
    const visible = (el: Element) => (el as HTMLElement).offsetParent !== null && el.getBoundingClientRect().width > 0;
    const small = [...document.querySelectorAll('main button, main input:not([type=checkbox]):not([type=radio]), .bell button, main a.button')]
      .filter(visible).filter((el) => el.getBoundingClientRect().height < 43.5)
      .map((el) => `${el.tagName.toLowerCase()} ${(el.textContent || (el as HTMLInputElement).name || '').trim().slice(0, 30)} ${Math.round(el.getBoundingClientRect().height)}px`);
    const unlabelled = [...document.querySelectorAll('input, select, textarea')].filter(visible)
      .filter((el) => !(el as HTMLInputElement).labels?.length && !el.getAttribute('aria-label')).length;
    const panel = document.querySelector('.bell__panel:not([hidden])')?.getBoundingClientRect();
    const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
    return {
      overflow: doc.scrollWidth - doc.clientWidth,
      off: panel ? Math.round(Math.max(0, -panel.left) + Math.max(0, panel.right - doc.clientWidth)) : 0,
      small, unlabelled, dupIds: ids.filter((x, i) => ids.indexOf(x) !== i),
      inline: [...document.querySelectorAll('[style]')].filter((el) => el.getAttribute('style') !== '').map((el) => `${el.tagName.toLowerCase()}.${el.className}[${el.getAttribute('style')}]`.slice(0, 80)),
    };
  });
  rec(`layout.${id}`, r.overflow <= 0 && r.off === 0 && r.unlabelled === 0 && r.dupIds.length === 0 && r.inline.length === 0, { ...r, inline: r.inline.slice(0, 3) });
  if (r.small.length) note(`layout.small-targets.${id}`, r.small.slice(0, 6));
}
/** Screenshot at the three widths, with layout checks at each; restores the width. */
async function shoot(w: Who, name: string, widths = [1280, 390]) {
  const before = w.page.viewportSize()!;
  for (const width of widths) {
    await w.page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
    await sleep(200);
    await audit(w.page, `${name}.${width}`);
    await w.page.screenshot({ path: join(SHOTS, `${name}-${width}.png`), fullPage: !name.startsWith('bell') });
  }
  await w.page.setViewportSize(before);
}

const card = (p: Page, text: string | RegExp = PRODUCT) => p.locator('section.auction-card').filter({ hasText: text });
const latestAuction = async () => String((await pool.query(`SELECT id FROM auctions ORDER BY created_at DESC LIMIT 1`)).rows[0].id);

async function sendRequest(w: Who, tag: string) {
  const p = w.page;
  await p.goto(`${ORIGIN}/seller`);
  const start = p.getByRole('button', { name: /^Request to join/ }).first();
  await press(w, `${tag}.request-to-join`, start);
  const consent = p.getByLabel('I agree to share my company details with this buyer');
  await consent.waitFor();
  rec(`${tag}.consent-unticked`, !(await consent.isChecked()));
  rec(`${tag}.focus-moves-into-form`, /^input/.test(await focused(p)), await focused(p));
  const company = p.getByLabel(/Company name/);
  if (!(await company.inputValue())) {
    await company.fill(tag === 's1' ? 'Alpha Wires Pvt Ltd' : 'Bharat Cables Pvt Ltd');
    await p.getByLabel(/GSTIN/).fill(tag === 's1' ? '27AAAPA1234A1Z5' : '29BBBPB2345B1Z6');
    await p.getByLabel('Contact person name').fill(tag === 's1' ? 'Asha Rao' : 'Bhavin Shah');
    await p.getByLabel('Contact phone').fill(tag === 's1' ? '9876500001' : '9876500002');
  }
  return consent;
}
async function submitRequest(w: Who, tag: string, consent: Locator) {
  await press(w, `${tag}.consent-checkbox`, consent, 'Space');
  await press(w, `${tag}.send-request`, w.page.getByRole('button', { name: 'Send request' }));
  await check(`${tag}.request-sent`, w.page, `Request sent for ${PRODUCT}.`);
  await check(`${tag}.badge-waiting`, w.page, 'Waiting for approval');
}
async function accept(w: Who, tag: string) {
  const box = w.page.getByRole('checkbox').first();
  await box.waitFor({ timeout: 8000 });
  await box.check();
  await w.page.getByRole('button', { name: 'Accept' }).click();
  await check(`${tag}.rules-accepted`, w.page, 'Rules and terms you accepted');
}
async function placeBid(w: Who, tag: string, amount: string) {
  const input = w.page.getByRole('textbox', { name: /bid|price/i }).first();
  await input.fill(amount);
  await input.press('Enter');
  const confirm = w.page.getByRole('button', { name: /Yes|Confirm/ });
  await sleep(800);
  if (await confirm.count()) await confirm.first().click();
  await check(`${tag}.bid-${amount}`, w.page, /accepted/i);
}

async function runA(b: Who, s1: Who, s2: Who) {
  console.log('--- part 8 run A');
  const pw = demoCycle();
  await login(b, 'cycle-buyer@example.com', pw.get('cycle-buyer@example.com')!);
  await login(s1, 'cycle-seller1@example.com', pw.get('cycle-seller1@example.com')!);
  await login(s2, 'cycle-seller2@example.com', pw.get('cycle-seller2@example.com')!);

  // The "listed form" itself.
  await b.page.goto(`${ORIGIN}/buyer/auctions/new`);
  await b.page.getByRole('radio', { name: /Private/ }).waitFor();
  rec('form.default-private', await b.page.getByRole('radio', { name: /Private/ }).isChecked());
  const privateRadio = b.page.getByRole('radio', { name: /Private/ });
  await press(b, 'form.visibility-radio', privateRadio, 'ArrowDown');
  rec('form.arrow-selects-listed', await b.page.getByRole('radio', { name: /Listed/ }).isChecked());
  await check('form.listed-note', b.page, 'Every registered seller can see your business name');
  await shoot(b, 'listed-form', [1280, 768, 390]);

  await b.page.goto(`${ORIGIN}/buyer`);
  await check('a2.listed-draft-card', b.page, 'Listed');
  await press(b, 'a2.publish', card(b.page).getByRole('button', { name: 'Publish' }));
  await check('a2.scheduled', b.page, 'Scheduled');
  await check('a2.min-2-warning', b.page, 'At least 2 approved sellers are needed by the start time, or the auction will wait for a new time.');
  await shoot(b, 'buyer-home-listed');
  const manage = b.page.getByRole('link', { name: /Manage suppliers/ });
  rec('a3.manage-suppliers-exists', (await manage.count()) > 0);
  await manage.first().click();
  await check('a3.no-requests-yet', b.page, 'No requests yet.');
  rec('r99.no-everyone-has-bid-text-with-nobody-approved', !/Everyone invited has bid/.test(await body(b.page)));
  const auctionId = await latestAuction();

  await s1.page.goto(`${ORIGIN}/seller`);
  await check('a4.listing', s1.page, 'Upcoming listed auctions');
  await check('a4.not-verified-note', s1.page, /not verified by Dippr/);
  await shoot(s1, 'seller-home-listing', [1280, 768, 390]);
  const listingText = await body(s1.page);
  rec('a4.no-prices-or-terms-on-listing', !/90\.00|60\.00|0\.50|Delivered to the buyer works|cycle-buyer/.test(listingText));
  const c1 = await sendRequest(s1, 's1');
  await shoot(s1, 'request-form', [1280, 390]);
  // Unticked consent must be refused with a message.
  await s1.page.getByRole('button', { name: 'Send request' }).click();
  await check('a5.consent-required-message', s1.page, /agree|consent|tick/i);
  await submitRequest(s1, 's1', c1);
  await shoot(s1, 'seller-request-sent', [390]);
  await submitRequest(s2, 's2', await sendRequest(s2, 's2'));

  rec('a7.bell-live-2-unread', await waitUnread(b.page, 2), await unread(b.page));
  await check('a7.panel-updated-live', b.page, 'Approve request from Alpha Wires Pvt Ltd');
  await shoot(b, 'requests-panel', [1280, 768, 390]);
  await b.page.setViewportSize({ width: 390, height: 844 });
  const lines = await b.page.getByText('27AAAPA1234A1Z5').first().evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
  });
  rec('r99.gstin-one-line-at-390', lines === 1, lines);
  await b.page.setViewportSize({ width: 1280, height: 900 });
  // Keyboard use of the bell.
  await press(b, 'bell.open', bell(b.page));
  await check('a7.bell-item', b.page, `New join request for ${PRODUCT}.`);
  await shoot(b, 'bell-buyer', [1280, 390]);
  await b.page.keyboard.press('Escape');
  rec('kbd.bell.escape-closes-and-returns-focus', !(await b.page.locator('#notification-panel').isVisible()) && /Notifications/.test(await focused(b.page)), await focused(b.page));
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.press('Tab');
  rec('kbd.bell.tab-reaches-item', /New join request/.test(await focused(b.page)), await focused(b.page));
  await b.page.keyboard.press('Enter');
  rec('a7.item-opens-auction', b.page.url().includes(auctionId), b.page.url().replace(ORIGIN, ''));
  rec('a7.item-marked-read', await waitUnread(b.page, 1), await unread(b.page));
  note('kbd.focus-after-opening-notification', await focused(b.page));

  await press(b, 'a8.approve-alpha', b.page.getByRole('button', { name: 'Approve request from Alpha Wires Pvt Ltd' }));
  await check('a8.approved-1', b.page, /Approved: 1/);
  await sleep(500);
  rec('r98.focus-kept-after-approve', !/^body/.test(await focused(b.page)), await focused(b.page));
  await press(b, 'a8.approve-bharat', b.page.getByRole('button', { name: 'Approve request from Bharat Cables Pvt Ltd' }));
  await check('a8.approved-2', b.page, /Approved: 2/);
  rec('a8.warning-gone', !(await body(b.page)).includes('At least 2 approved sellers'));
  await shoot(b, 'requests-panel-approved', [1280, 390]);

  for (const [w, tag] of [[s1, 's1'], [s2, 's2']] as const) {
    rec(`a9.${tag}.bell-1`, await waitUnread(w.page, 1), await unread(w.page));
    await bell(w.page).click();
    await check(`a9.${tag}.approved-item`, w.page, `You are approved to join ${PRODUCT}.`);
    if (tag === 's1') await shoot(w, 'bell-seller', [390, 1280]);
    await w.page.getByRole('button', { name: /You are approved to join/ }).click();
    rec(`a9.${tag}.opens-room`, w.page.url().includes(`/seller/auctions/${auctionId}`));
    await accept(w, `a10.${tag}`);
  }
  await setStart(auctionId, 2);
  await waitState(auctionId, 'live');
  await check('a10.s1-live', s1.page, 'Live', 8000);
  await placeBid(s1, 'a10.s1', '85.00');
  await placeBid(s2, 'a10.s2', '80.00');
}

async function runB(b: Who, s1: Who, s2: Who) {
  console.log('--- part 8 run B');
  demoCycle();
  const auctionId = await latestAuction();
  await b.page.goto(`${ORIGIN}/buyer`);
  await card(b.page).filter({ hasText: 'Draft' }).getByRole('button', { name: 'Publish' }).click();
  await sleep(500);
  for (const [w, tag] of [[s1, 's1'], [s2, 's2']] as const) {
    const consent = await sendRequest(w, tag);
    await consent.check();
    await w.page.getByRole('button', { name: 'Send request' }).click();
    await check(`b2.${tag}.sent`, w.page, `Request sent for ${PRODUCT}.`);
  }
  await b.page.goto(`${ORIGIN}/buyer/auctions/${auctionId}/live`);
  await b.page.getByRole('button', { name: 'Approve request from Alpha Wires Pvt Ltd' }).click();
  await check('b3.approved-1', b.page, /Approved: 1/);
  await s1.page.goto(`${ORIGIN}/seller/auctions/${auctionId}/live`);
  await accept(s1, 'b3.s1');
  await s2.page.goto(`${ORIGIN}/seller`);
  await s2.page.getByRole('heading', { name: 'Upcoming listed auctions' }).waitFor();

  await setStart(auctionId, 2);
  rec('b4.waiting', await waitState(auctionId, 'waiting'), await stateOf(auctionId));
  await check('b4.banner', b.page, 'Waiting for a new start time');
  await bell(b.page).click();
  await check('b4.buyer-notice', b.page, `${PRODUCT} did not start. Choose a new time.`);
  await b.page.keyboard.press('Escape');
  await shoot(b, 'waiting-buyer-room', [1280, 768, 390]);

  // Approved seller's room while waiting.
  await check('b4.seller-room-says-waiting', s1.page, 'Waiting for a new start time');
  const room = await body(s1.page);
  rec('b4.seller-room-no-final-bid-text-while-waiting', !/Your final bid|You placed no bid/.test(room), room.replace(/\s+/g, ' ').slice(0, 400));
  rec('b4.seller-room-no-counts', !/Approved: \d|fewer than/.test(room));
  await shoot(s1, 'waiting-seller-room', [1280, 390]);
  await s1.page.goto(`${ORIGIN}/seller`);
  await check('b4.seller-home-waiting', s1.page, 'The auction did not start yet. The buyer will choose a new start time.');
  await s2.page.goto(`${ORIGIN}/seller`);
  await check('b4.requester-sees-waiting', s2.page, 'Waiting for a new start time. The buyer will choose it.');
  await shoot(s2, 'waiting-seller-home', [1280, 390]);
  await b.page.goto(`${ORIGIN}/buyer`);
  await check('b4.buyer-home-banner', b.page, 'Waiting for a new start time');
  await shoot(b, 'waiting-buyer-home', [1280, 390]);

  await b.page.goto(`${ORIGIN}/buyer/auctions/${auctionId}/live`);
  await press(b, 'b5.choose-new-time', b.page.getByRole('button', { name: 'Choose new time' }));
  const input = b.page.getByLabel('New start time (IST)');
  await input.waitFor();
  await sleep(300);
  rec('r98.focus-on-new-time-field', await input.evaluate((el) => el === document.activeElement), await focused(b.page));
  const ist = (min: number) => new Date(Date.now() + min * 60_000 + 330 * 60_000).toISOString().slice(0, 16);
  await input.fill(ist(10));
  await b.page.getByRole('button', { name: 'Save new time' }).click();
  await check('b5.too-soon-message', b.page, /more than 15 minutes/i);
  await input.fill(ist(20));
  await shoot(b, 'new-time-form', [1280, 390]);
  await press(b, 'b5.save-new-time', b.page.getByRole('button', { name: 'Save new time' }));
  await check('b5.scheduled-again', b.page.locator('.state-banner'), 'Scheduled');
  for (const [w, tag] of [[s1, 's1'], [s2, 's2']] as const) {
    await bell(w.page).click();
    await check(`b5.${tag}.new-time-notice`, w.page, new RegExp(`New start time for ${PRODUCT}: `));
    if (tag === 's2') await shoot(w, 'bell-seller-new-time', [390]);
    await w.page.keyboard.press('Escape');
  }
  await b.page.getByRole('button', { name: 'Approve request from Bharat Cables Pvt Ltd' }).click();
  await check('b6.approved-2', b.page, /Approved: 2/);
  await s2.page.goto(`${ORIGIN}/seller/auctions/${auctionId}/live`);
  await accept(s2, 'b7.s2');
  await s1.page.goto(`${ORIGIN}/seller/auctions/${auctionId}/live`);
  await setStart(auctionId, 2);
  rec('b7.live', await waitState(auctionId, 'live'));
  await check('b7.s1-sees-live', s1.page.locator('.state-banner'), 'Live', 8000);
}

async function cancelAndReject(b: Who, s1: Who, s2: Who) {
  console.log('--- cancel notices and reject');
  demoCycle();
  const auctionId = await latestAuction();
  await b.page.goto(`${ORIGIN}/buyer`);
  await card(b.page).filter({ hasText: 'Draft' }).getByRole('button', { name: 'Publish' }).click();
  await sleep(500);
  for (const [w, tag] of [[s1, 's1'], [s2, 's2']] as const) {
    const consent = await sendRequest(w, tag);
    await consent.check();
    await w.page.getByRole('button', { name: 'Send request' }).click();
    await sees(w.page, `Request sent for ${PRODUCT}.`);
  }
  const s3 = await seller();
  await ask(s3, auctionId, 'Reject Me Co', 9);
  await b.page.goto(`${ORIGIN}/buyer/auctions/${auctionId}/live`);
  await b.page.getByRole('button', { name: 'Approve request from Alpha Wires Pvt Ltd' }).click();
  await check('c.approved-1', b.page, /Approved: 1/);
  const reject = b.page.getByRole('button', { name: 'Reject request from Reject Me Co' });
  await press(b, 'c.reject-without-reason', reject);
  await check('c.reason-required-message', b.page, 'Write a reason of 10 to 500 characters.');
  const rejectCard = b.page.locator('div.notice').filter({ has: reject });
  await rejectCard.getByLabel('Reason for rejection (the seller sees it)').fill('Delivery area <b>not</b> covered');
  await rejectCard.getByLabel('Reason for rejection (the seller sees it)').press('Enter');
  await check('c.rejected-shown-escaped', b.page, 'Your reason: Delivery area <b>not</b> covered');
  await setStart(auctionId, 2);
  await waitState(auctionId, 'waiting');
  await s1.page.goto(`${ORIGIN}/seller/auctions/${auctionId}/live`);
  await check('r93.waiting-room-banner', s1.page, 'Waiting for a new start time');
  const offered = await s1.page.getByRole('button', { name: 'Accept' }).count();
  const waitingText = await body(s1.page);
  rec('r93.rules-offered-while-waiting-no-final-bid', offered === 1 && !/Your final bid|You placed no bid/.test(waitingText), { offered });
  await accept(s1, 'r93.s1');
  for (const w of [s1, s2]) await w.page.goto(`${ORIGIN}/seller`);
  await s1.page.getByRole('heading', { name: 'Upcoming listed auctions' }).waitFor();
  await s2.page.getByRole('heading', { name: 'Upcoming listed auctions' }).waitFor();
  await sleep(1000);
  const before = [await unread(s1.page), await unread(s2.page)];
  await b.page.getByLabel(/^Reason\./).fill('Requirement changed, buying postponed');
  await b.page.getByRole('button', { name: 'Cancel auction' }).click();
  await b.page.getByRole('button', { name: 'Yes, cancel the auction' }).click();
  await check('c.buyer-cancelled', b.page, 'Auction cancelled. Reason: Requirement changed, buying postponed');
  rec('c.approved-seller-bell-live', await waitUnread(s1.page, before[0]! + 1), [before[0], await unread(s1.page)]);
  rec('c.requester-bell-live', await waitUnread(s2.page, before[1]! + 1), [before[1], await unread(s2.page)]);
  const rejected = (await s3.call('GET', '/notifications')).body!.items as { type: string }[];
  rec('c.rejected-seller-gets-no-cancel-notice', !rejected.some((i) => i.type === 'auction_cancelled'), rejected.map((i) => i.type));
  await check('c.requester-home-updates-live', s2.page, 'The buyer cancelled this auction.');
  await shoot(s2, 'cancel-requester-home', [1280, 390]);
  await bell(s2.page).click();
  await check('c.cancel-item-text', s2.page, `The auction for ${PRODUCT} was cancelled.`);
  await shoot(s2, 'bell-cancel', [390]);
  await s2.page.getByRole('button', { name: /was cancelled/ }).first().click();
  rec('c.requester-item-goes-home', new URL(s2.page.url()).pathname === '/seller', new URL(s2.page.url()).pathname);
}

async function reconnectAndPages() {
  console.log('--- reconnect, page changes');
  const { PASSWORD: pw } = await import('./l07g-lib.ts');
  const fresh = await buyer('Pages Metals');
  const b = await open('pages', 1280);
  await login(b, fresh.email, pw);
  await b.page.goto(`${ORIGIN}/buyer`);
  await bell(b.page).waitFor();
  await sleep(1000);
  const start = { sockets: b.sockets, api: b.api.length };
  const steps: [string, () => Promise<unknown>][] = [];
  for (let i = 0; i < 3; i += 1) {
    steps.push(['create', () => b.page.locator('a[href="/buyer/auctions/new"]').first().click()]);
    steps.push(['home', () => b.page.locator('nav.site-nav a[href="/buyer"]').click()]);
  }
  const headerSeen: boolean[] = [];
  for (const [, go] of steps) {
    await go();
    headerSeen.push((await bell(b.page).count()) === 1);
    await sleep(700);
  }
  note('bell.visible-immediately-after-page-change', headerSeen);
  const nav = steps;
  const used = b.api.slice(start.api);
  const count: Record<string, number> = {};
  for (const p of used) count[p.replace(/[0-9a-f-]{36}/, ':id')] = (count[p.replace(/[0-9a-f-]{36}/, ':id')] ?? 0) + 1;
  note('bell.page-changes', { navigations: nav.length, newWebSockets: b.sockets - start.sockets, apiCalls: used.length, byPath: count });
  rec('bell.no-new-socket-on-client-navigation', b.sockets - start.sockets === 0, `${b.sockets - start.sockets} new WebSockets for ${nav.length} page changes`);

  await b.page.goto(`${ORIGIN}/buyer`);
  await bell(b.page).waitFor();
  await sleep(1000);
  const b2 = await buyer('Reconnect Metals');
  const w = await open('reconnect', 1280);
  await login(w, b2.email, (await import('./l07g-lib.ts')).PASSWORD);
  const { listed } = await import('./l07g-lib.ts');
  const a = await listed(b2, { product: 'Reconnect product' });
  await w.page.goto(`${ORIGIN}/buyer/auctions/${a}/live`);
  await check('rc.room-live', w.page, 'Connected. Updates are live.');
  cutSockets();
  await check('rc.room-shows-disconnected', w.page, /Disconnected or catching up/);
  for (let i = 0; i < 3; i += 1) await ask(await seller(), a, `Offline Co ${i}`, 20 + i);
  await sleep(1500);
  rec('rc.nothing-while-cut', (await unread(w.page)) === 0, await unread(w.page));
  restoreSockets();
  rec('rc.3-appear-after-reconnect', await waitUnread(w.page, 3, 20_000), await unread(w.page));
  await check('rc.room-live-again', w.page, 'Connected. Updates are live.', 20_000);
  await bell(w.page).click();
  const items = await w.page.locator('.bell__item').count();
  rec('rc.each-exactly-once', items === 3, items);
  await w.page.keyboard.press('Escape');
  rec('rc.panel-has-3-companies', (await w.page.getByRole('button', { name: /^Approve request from Offline Co/ }).count()) === 3);
  // server restart
  await stopServer();
  await sleep(2500);
  await startServer(LOG);
  await check('rc.live-after-server-restart', w.page, 'Connected. Updates are live.', 25_000);
  await ask(await seller(), a, 'After Restart Co', 30);
  rec('rc.push-after-restart', await waitUnread(w.page, 4, 25_000), await unread(w.page));
  // logout stops pushes and clears the bell for the next account in the same tab
  await w.page.getByRole('button', { name: 'Log out' }).click();
  await w.page.getByLabel('Email').waitFor();
  rec('rc.no-bell-after-logout', (await bell(w.page).count()) === 0);
  await login(w, b2.email, (await import('./l07g-lib.ts')).PASSWORD);
  await bell(w.page).waitFor();
  await pool.query(`DELETE FROM sessions WHERE sess->>'userId' = $1`, [b2.id]);
  await w.page.locator('a[href="/buyer/auctions/new"]').first().click();
  await w.page.getByLabel('Email').waitFor({ timeout: 10_000 });
  rec('r97.expired-session-goes-to-login-without-account', (await bell(w.page).count()) === 0 && !(await body(w.page)).includes(b2.email));
}

/** A busy Listed live room must not use up the buyer's own API budget (SEC-046), or cancel stops working. */
async function busyRoom() {
  console.log('--- busy listed live room');
  const { PASSWORD, listed, approve, acceptRules, bid, emit } = await import('./l07g-lib.ts');
  const b = await buyer('Busy Metals');
  const sellers = [await seller(), await seller(), await seller()];
  const a = await listed(b, { product: 'Busy product', ceiling: '100000.00' });
  for (const [i, s] of sellers.entries()) {
    await ask(s, a, `Busy Co ${i}`, 60 + i);
    await approve(b, a, `Busy Co ${i}`);
    await acceptRules(s, a);
  }
  await setStart(a, 1);
  await waitState(a, 'live');
  const w = await open('busy-buyer', 1280);
  await login(w, b.email, PASSWORD);
  await w.page.goto(`${ORIGIN}/buyer/auctions/${a}/live`);
  await check('busy.room-live', w.page, 'Connected. Updates are live.');
  await sleep(61_000); // let the setup calls leave the 1-minute window
  const socks = [];
  for (const s of sellers) {
    const sock = await s.socket();
    await emit(s, sock, 'join_auction', { auctionId: a });
    socks.push(sock);
  }
  const n0 = w.api.length;
  let accepted = 0;
  const t0 = Date.now();
  // About 3 bids per second for 45 s (the demo-scale rate measured by the NFR-01 check).
  for (let i = 0; i < 135; i += 1) {
    const k = i % 3;
    const out = await bid(sellers[k]!, socks[k]!, a, `${90000 - i * 10}.00`);
    if (out.accepted) accepted += 1;
    await sleep(Math.max(0, t0 + (i + 1) * 333 - Date.now()));
  }
  await sleep(500);
  const calls = w.api.slice(n0).filter((x) => x.endsWith('/requests')).length;
  note('busy.all-buyer-page-api-calls', w.api.slice(n0));
  const cancel = await b.call('POST', `/auctions/${a}/cancel`, { reason: 'checking cancel still works' });
  rec('busy.buyer-not-rate-limited-by-own-page', cancel.status === 200 || cancel.status === 204,
    { acceptedBids: accepted, seconds: Math.round((Date.now() - t0) / 1000), requestsPanelFetches: calls, cancelStatus: cancel.status });
  const text = await body(w.page);
  note('busy.panel-text-has-rate-limit-error', /Too many attempts/.test(text));
  await w.page.screenshot({ path: join(SHOTS, 'defect-busy-room-rate-limited-1280.png'), fullPage: false });
  for (const x of socks) x.disconnect();
}

/** Business name prompt, duplicate name, XSS rendering, many page loads (rate limit), long text at 390 px. */
async function nameAndXss() {
  console.log('--- business name and XSS');
  const { PASSWORD, create, listed } = await import('./l07g-lib.ts');
  await buyer('Taken Name Traders');
  const b = await buyer(null);
  const evil = '<img src=x onerror=alert(1)>';
  await create(b, { product: `XSS ${evil}` });
  const w = await open('namer', 390);
  await login(w, b.email, PASSWORD);
  await w.page.goto(`${ORIGIN}/buyer`);
  await w.page.getByRole('button', { name: 'Publish' }).click();
  await check('name.prompt', w.page, 'Your business name');
  const input = w.page.getByRole('textbox', { name: 'Your business name' });
  await sleep(300);
  rec('r98.focus-on-business-name-field', await input.evaluate((el) => el === document.activeElement), await focused(w.page));
  await input.fill('taken name  traders');
  await input.press('Enter');
  await check('name.taken-message', w.page, /already|taken|in use/i);
  await input.fill('a@b.com');
  await input.press('Enter');
  await check('name.at-sign-message', w.page, /@/);
  await shoot(w, 'business-name-prompt', [390]);
  await input.fill(`Evil ${evil} Co`);
  await input.press('Enter');
  await check('name.saved-and-published', w.page, 'Scheduled', 8000);
  const long = await listed(b, { product: `LongUnbroken${'x'.repeat(150)}` });
  void long;
  const s = await seller();
  const sw = await open('xss-seller', 390);
  await login(sw, s.email, PASSWORD);
  await sw.page.goto(`${ORIGIN}/seller`);
  await check('xss.buyer-name-as-text', sw.page, `Evil ${evil} Co`);
  rec('xss.no-element-created', (await sw.page.locator('main img').count()) === 0);
  await shoot(sw, 'seller-listing-long-text', [390]);
}

async function invitePanel() {
  console.log('--- invite panel: fetched on first open');
  const { PASSWORD, create, inviteToken, claim } = await import('./l07g-lib.ts');
  const b = await buyer('Panel Metals');
  const ids: string[] = [];
  for (let i = 0; i < 5; i += 1) ids.push(await create(b, { product: `Panel ${i}`, visibility: 'private' }));
  await inviteToken(b, ids[0]!);
  await claim(await seller(), await inviteToken(b, ids[0]!), 'Panel Joined Co', 70);
  const w = await open('panel', 1280);
  await login(w, b.email, PASSWORD);
  const n0 = w.api.length;
  await w.page.goto(`${ORIGIN}/buyer`);
  await card(w.page, 'Panel 4').waitFor();
  await sleep(1500);
  const invites = () => w.api.slice(n0).filter((x) => x.endsWith('/invites')).length;
  rec('panel.no-invite-fetch-on-page-load', invites() === 0, w.api.slice(n0));
  const summary = card(w.page, 'Panel 0').locator('summary');
  rec('panel.summary-counts-before-open', /1 registered, 1 unused/.test(await summary.innerText()), await summary.innerText());
  await press(w, 'panel.open-by-keyboard', summary);
  await card(w.page, 'Panel 0').locator('tbody tr').first().waitFor();
  rec('panel.one-fetch-on-first-open', invites() === 1 && (await card(w.page, 'Panel 0').locator('tbody tr').count()) === 2, invites());
  await summary.click();
  await summary.click();
  await sleep(500);
  rec('panel.no-refetch-on-reopen', invites() === 1, invites());
  await card(w.page, 'Panel 1').locator('summary').click();
  await check('panel.empty-state', card(w.page, 'Panel 1'), 'No invite links yet.');
  await card(w.page, 'Panel 1').getByRole('button', { name: 'New invite link' }).click();
  await card(w.page, 'Panel 1').locator('tbody tr').first().waitFor();
  rec('panel.create-shows-row-and-count', /0 registered, 1 unused/.test(await card(w.page, 'Panel 1').locator('summary').innerText()));
}

async function manyNavigations() {
  console.log('--- request budget per page load');
  const { PASSWORD } = await import('./l07g-lib.ts');
  for (const role of ['buyer', 'seller'] as const) {
    const u = role === 'buyer' ? await buyer('Budget Buyer') : await seller();
    const w = await open(`budget-${role}`, 1280);
    await login(w, u.email, PASSWORD);
    await sleep(800);
    const n0 = w.api.length;
    await w.page.goto(`${ORIGIN}/${role}`);
    await sleep(1500);
    note(`budget.${role}-home-load`, { apiCalls: w.api.length - n0, paths: w.api.slice(n0) });
    if (role !== 'buyer') continue;
    // Regression: collapsed invite panels must not each fetch their list (SEC-046).
    const { create } = await import('./l07g-lib.ts');
    await create(u as Awaited<ReturnType<typeof buyer>>);
    await create(u as Awaited<ReturnType<typeof buyer>>);
    const n1 = w.api.length;
    const invites = () => w.api.slice(n1).filter((p) => p.endsWith('/invites')).length;
    await w.page.goto(`${ORIGIN}/buyer`);
    await w.page.locator('section.auction-card summary').nth(1).waitFor();
    await sleep(1000);
    rec('budget.collapsed-invite-panels-do-not-fetch', invites() === 0, invites());
    await w.page.locator('section.auction-card summary').first().click();
    await check('budget.opened-invite-panel-loads', w.page, 'No invite links yet.');
    rec('budget.only-the-opened-panel-fetches', invites() === 1, invites());
  }
}

async function main() {
  mkdirSync(SHOTS, { recursive: true });
  await startProxy(certDir);
  await startServer(LOG);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const b = await open('buyer', 1280);
  const s1 = await open('s1', 390);
  const s2 = await open('s2', 1280);
  for (const [name, fn] of [
    ['runA', () => runA(b, s1, s2)], ['runB', () => runB(b, s1, s2)], ['cancel', () => cancelAndReject(b, s1, s2)],
    ['reconnect', reconnectAndPages], ['name', nameAndXss], ['budget', manyNavigations], ['panel', invitePanel], ['busy', busyRoom],
  ] as const) {
    if (process.argv[4] && !process.argv[4].split(',').includes(name)) continue;
    try { await fn(); } catch (e) {
      rec(`${name}.harness-error`, false, String((e as Error).message).slice(0, 500));
      for (const w of [b, s1, s2]) await w.page.screenshot({ path: join(certDir, '..', `err-${name}-${w.name}.png`), fullPage: true });
    }
  }
  rec('ui.no-console-errors-or-csp-violations', issues.length === 0, issues.slice(0, 5));
}

main()
  .catch((e: Error) => { console.error('HARNESS ERROR', e.message); process.exitCode = 1; })
  .finally(async () => {
    console.log(`failures: ${failures}`);
    await browser?.close();
    await stopAll();
    process.exit(failures ? 1 : 0);
  });
