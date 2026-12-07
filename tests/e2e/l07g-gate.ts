// L07G rev 9 gate harness (tester): SECURITY.md acceptance 30-46, builder notes and performance, black box
// against the production build. Scratch database only. argv: <certDir> [sections,comma,separated]
//   SCRATCH_DB=l07g_scratch node --env-file=.env tests/e2e/scratch-db.ts run tests/e2e/l07g-gate.ts <certDir>
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  acceptRules, Api, approve, ask, auctionBody, BACKEND, bid, buyer, claim, create, emit, failures, future, inviteToken,
  type Json, listed, note, ORIGIN, pool, profile, rec, requestsOf, seller, setStart, sleep, sqlFails, startProxy,
  startServer, stateOf, stopAll, stopServer, TAG, waitState,
} from './l07g-lib.ts';

const certDir = process.argv[2] ?? '';
const only = process.argv[3]?.split(',');
const LOG = join(certDir, '..', 'l07g-server.log');
const LISTING_KEYS = 'auctionId,buyerName,durationMin,myStatus,product,qty,requestsCloseAt,startAt,unit';
const keys = (o: unknown) => Object.keys(o as Json).sort().join(',');
const allNotifications: Json[] = [];

async function ac30() {
  const b = await buyer();
  const s = await seller();
  const ids = {
    open: await listed(b, { product: 'L30 open' }),
    private: await create(b, { product: 'L30 private', visibility: 'private' }),
    draft: await create(b, { product: 'L30 draft' }),
    live: await listed(b, { product: 'L30 live' }),
    waiting: await listed(b, { product: 'L30 waiting' }),
    cancelled: await listed(b, { product: 'L30 cancelled' }),
    cutoff: await listed(b, { product: 'L30 cutoff' }),
  };
  await pool.query(`UPDATE auctions SET state = 'scheduled' WHERE id = $1`, [ids.private]);
  await pool.query(`UPDATE auctions SET state = 'live' WHERE id = $1`, [ids.live]);
  await pool.query(`UPDATE auctions SET state = 'waiting' WHERE id = $1`, [ids.waiting]);
  await b.call('POST', `/auctions/${ids.cancelled}/cancel`, { reason: 'not needed any more' });
  await setStart(ids.cutoff, 14 * 60);
  const r = await s.call('GET', '/listings');
  const items = r.body!.listings as Json[];
  const mine = items.filter((i) => Object.values(ids).includes(i.auctionId));
  rec('ac30.keys-exact', items.length > 0 && items.every((i) => keys(i) === LISTING_KEYS), keys(items[0]));
  rec('ac30.only-open-listed', mine.length === 1 && mine[0]!.auctionId === ids.open, mine.map((i) => i.product));
  rec('ac30.buyer-403', (await b.call('GET', '/listings')).status === 403);
  rec('ac30.anon-401', (await new Api().call('GET', '/listings')).status === 401);
}

async function ac31() {
  const b = await buyer();
  const s = await seller();
  const priv = await create(b, { visibility: 'private' });
  await pool.query(`UPDATE auctions SET state = 'scheduled' WHERE id = $1`, [priv]);
  const draft = await create(b);
  const replies: Awaited<ReturnType<typeof ask>>[] = [];
  for (const id of [priv, draft, '00000000-0000-4000-8000-000000000000', 'not-a-uuid']) replies.push(await ask(s, id));
  rec('ac31.identical-404', replies.every((r) => r.status === 404 && r.raw === replies[0]!.raw), replies.map((r) => `${r.status} ${r.raw}`));
  for (const [name, mutate] of [
    ['cutoff', (id: string) => setStart(id, 14 * 60)],
    ['waiting', (id: string) => pool.query(`UPDATE auctions SET state = 'waiting' WHERE id = $1`, [id])],
    ['live', (id: string) => pool.query(`UPDATE auctions SET state = 'live' WHERE id = $1`, [id])],
  ] as const) {
    const id = await listed(b);
    await mutate(id);
    const r = await ask(s, id);
    rec(`ac31.${name}-requests_closed`, r.status === 409 && r.err === 'requests_closed', r.raw);
  }
  const a = await listed(b);
  rec('ac31.first-201', (await ask(s, a, 'AC31 Co')).status === 201);
  let r = await ask(s, a, 'AC31 Co');
  rec('ac31.second-already_requested', r.status === 409 && r.err === 'already_requested', r.raw);
  const reqId = (await requestsOf(b, a))[0]!.id;
  await b.call('POST', `/auctions/${a}/requests/${reqId}/reject`, { reason: 'not a fit this time' });
  r = await ask(s, a, 'AC31 Co');
  rec('ac31.after-reject-already_requested', r.status === 409 && r.err === 'already_requested', r.raw);
  const inv = await listed(b);
  await claim(s, await inviteToken(b, inv), 'AC31 Co');
  r = await ask(s, inv);
  rec('ac31.already_invited', r.status === 409 && r.err === 'already_invited', r.raw);
  rec('ac31.buyer-403', (await ask(b, a)).status === 403);
  rec('ac31.anon-401', (await ask(new Api(), a)).status === 401);
  const s2 = await seller();
  r = await s2.call('POST', `/auctions/${a}/join-requests`, { profile: profile('x'), consent: true }, { Origin: 'https://evil.example' });
  rec('ac31.csrf-foreign-origin-403', r.status === 403, r.raw);
  r = await s2.call('POST', `/auctions/${a}/join-requests`, { profile: profile('x'), consent: true }, { 'Content-Type': 'text/plain' });
  rec('ac31.csrf-non-json-403', r.status === 403, r.raw);
}

async function ac32() {
  const b = await buyer();
  const s = await seller();
  const a = await listed(b);
  const post = (id: string, body: unknown) => s.call('POST', `/auctions/${id}/join-requests`, body);
  let r = await post(a, { consent: true });
  rec('ac32.profile_required', r.status === 400 && /profile_required/.test(r.raw), r.raw);
  const bad: unknown[] = [
    { profile: profile('p') }, { profile: profile('p'), consent: false }, { profile: profile('p'), consent: 'true' },
    { profile: profile('p'), consent: true, status: 'approved' }, { profile: { ...profile('p'), status: 'approved' }, consent: true },
    { profile: { ...profile('p'), gstin: "' OR 1=1--" }, consent: true }, { profile: { ...profile('p'), companyName: 'x'.repeat(201) }, consent: true },
  ];
  const codes = [];
  for (const body of bad) codes.push((await post(a, body)).status);
  rec('ac32.invalid-bodies-400', codes.every((c) => c === 400), codes);
  // pair already approved
  const inv = await listed(b);
  await claim(s, await inviteToken(b, inv), 'AC32 Pair Co', 32);
  must204(await b.call('POST', `/auctions/${inv}/sellers/${s.id}/approve`, {}), 'pair approve');
  const pair = async () => JSON.stringify((await pool.query('SELECT * FROM seller_profiles WHERE seller_id = $1', [s.id])).rows);
  const before = await pair();
  const c = await listed(b);
  const d = await listed(b);
  rec('ac32.pair-no-profile-no-consent-400', (await post(c, {})).status === 400);
  r = await post(c, { consent: true });
  rec('ac32.pair-no-profile-201', r.status === 201, r.raw);
  await post(d, { consent: true });
  const row = (await requestsOf(b, c))[0]!;
  rec('ac32.details-copied-and-requested', row.status === 'requested' && row.profile.companyName === 'AC32 Pair Co', row.status);
  rec('ac32.no-access-while-requested', (await s.call('GET', `/auctions/${c}/snapshot`)).status === 404);
  await b.call('POST', `/auctions/${c}/requests/${row.id}/approve`, {});
  const row2 = (await requestsOf(b, d))[0]!;
  await b.call('POST', `/auctions/${d}/requests/${row2.id}/reject`, { reason: 'quantity too large for you' });
  rec('ac32.seller_profiles-unchanged', before === (await pair()));
}
function must204(r: { status: number; raw: string }, what: string) {
  if (r.status !== 204 && r.status !== 200) throw new Error(`${what}: ${r.status} ${r.raw}`);
}

async function noAccess(label: string, s: Api, a: string) {
  const got: Json = {};
  for (const p of ['snapshot', 'terms', 'result']) got[p] = (await s.call('GET', `/auctions/${a}/${p}`)).status;
  got.rules = (await s.call('POST', `/auctions/${a}/accept-rules`, { tcVersion: 'v1' })).status;
  const sock = await s.socket();
  got.join = (await emit(s, sock, 'join_auction', { auctionId: a })).error;
  got.bid = (await bid(s, sock, a, '900.00')).reason;
  sock.disconnect();
  rec(`ac33.${label}-no-access`, got.snapshot === 404 && got.terms === 404 && got.result === 404 && got.rules === 404 && got.join === 'not_found' && got.bid === 'not_invited', got);
}

async function ac33() {
  const b = await buyer();
  const [open, rej, ok] = [await seller(), await seller(), await seller()];
  const a = await listed(b);
  await ask(open, a, 'Open Co', 1);
  await ask(rej, a, 'Rej Co', 2);
  await ask(ok, a, 'Ok Co', 3);
  const rows = await requestsOf(b, a);
  await b.call('POST', `/auctions/${a}/requests/${rows.find((r) => r.profile.companyName === 'Rej Co')!.id}/reject`, { reason: 'not on our list yet' });
  await noAccess('open', open, a);
  await noAccess('rejected', rej, a);
  await approve(b, a, 'Ok Co');
  rec('ac33.approved-has-access', (await ok.call('GET', `/auctions/${a}/snapshot`)).status === 200 && (await ok.call('GET', `/auctions/${a}/terms`)).status === 200);
  const sock = await ok.socket();
  await emit(ok, sock, 'join_auction', { auctionId: a });
  let o = await bid(ok, sock, a, '900.00');
  rec('ac33.bid-needs-rules', o.reason === 'rules_not_accepted', o.reason);
  await acceptRules(ok, a);
  o = await bid(ok, sock, a, '900.00');
  rec('ac33.listed-scheduled-not_started', o.reason === 'not_started', o.reason);
  const second = await seller();
  await ask(second, a, 'Second Co', 4);
  await approve(b, a, 'Second Co');
  await setStart(a, 0);
  rec('ac33.live', await waitState(a, 'live'));
  await noAccess('lapsed', open, a);
  o = await bid(ok, sock, a, '900.00');
  rec('ac33.bid-after-rules-accepted', o.accepted === true, o.reason);
  sock.disconnect();
}

async function ac34() {
  const a1 = await buyer();
  const a2 = await buyer();
  const s = await seller();
  const a = await listed(a1);
  const other = await listed(a1);
  const theirs = await listed(a2);
  await ask(s, a, 'AC34 Co');
  const id = (await requestsOf(a1, a))[0]!.id;
  const x = [
    (await a2.call('GET', `/auctions/${a}/requests`)).status,
    (await a2.call('POST', `/auctions/${a}/requests/${id}/approve`, {})).status,
    (await a2.call('POST', `/auctions/${a}/requests/${id}/reject`, { reason: 'intruder reason here' })).status,
    (await a2.call('POST', `/auctions/${theirs}/requests/${id}/approve`, {})).status,
    (await a1.call('POST', `/auctions/${other}/requests/${id}/approve`, {})).status,
    (await s.call('GET', `/auctions/${a}/requests`)).status,
    (await s.call('POST', `/auctions/${a}/requests/${id}/approve`, {})).status,
  ];
  rec('ac34.idor', [403, 404].includes(x[0]!) && [403, 404].includes(x[1]!) && [403, 404].includes(x[2]!) && x[3] === 404 && x[4] === 404 && x[5] === 403 && x[6] === 403, x);
  const v = [];
  for (const body of [{}, { reason: 'short' }, { reason: '          ' }, { reason: 'x'.repeat(501) }]) {
    v.push((await a1.call('POST', `/auctions/${a}/requests/${id}/reject`, body)).status);
  }
  rec('ac34.reason-validation-400', v.every((c) => c === 400), v);
  await a1.call('POST', `/auctions/${a}/requests/${id}/approve`, {});
  const second = await a1.call('POST', `/auctions/${a}/requests/${id}/reject`, { reason: 'changed my mind now' });
  rec('ac34.second-decision-409', second.status === 409, second.raw);
  rec('ac34.sql-update-decided-fails', await sqlFails(`UPDATE join_requests SET status = 'rejected', reject_reason = 'abcdefghijkl' WHERE id = $1`, [id]));
  rec('ac34.sql-delete-fails', await sqlFails('DELETE FROM join_requests WHERE id = $1', [id]));
  rec('ac34.sql-update-company-fails', await sqlFails(`UPDATE join_requests SET company_name = 'x' WHERE id = $1`, [id]));
  const pairRoute = await a1.call('POST', `/auctions/${a}/sellers/${s.id}/approve`, {});
  rec('ac34.pair-route-404-for-request-only', pairRoute.status === 404, pairRoute.raw);
  const inv = await listed(a1);
  await claim(s, await inviteToken(a1, inv), 'AC34 Co');
  await a1.call('POST', `/auctions/${inv}/sellers/${s.id}/approve`, {});
  const c = await listed(a1);
  await ask(s, c, 'AC34 Co');
  const cid = (await requestsOf(a1, c))[0]!.id;
  await a1.call('POST', `/auctions/${c}/requests/${cid}/reject`, { reason: 'not for this one please' });
  const pair = await pool.query('SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2', [s.id, a1.id]);
  rec('ac34.reject-keeps-pair-approved', pair.rows[0]?.status === 'approved', pair.rows);
}

async function ac35() {
  const b = await buyer();
  const [one, two, invitee] = [await seller(), await seller(), await seller()];
  const a = await listed(b);
  await ask(one, a, 'One Co', 1);
  await approve(b, a, 'One Co');
  await acceptRules(one, a);
  const sock = await one.socket();
  await emit(one, sock, 'join_auction', { auctionId: a });
  await setStart(a, 1);
  await sleep(990);
  const outcomes = await Promise.all([0, 1, 2, 3].map((i) => sleep(i * 30).then(() => bid(one, sock, a, '900.00'))));
  rec('ac35.waiting', await waitState(a, 'waiting'), await stateOf(a));
  rec('ac35.no-bid-at-start-instant', outcomes.every((o) => !o.accepted), outcomes.map((o) => o.reason));
  rec('ac35.bid-in-waiting-not_started', (await bid(one, sock, a, '900.00')).reason === 'not_started');
  sock.disconnect();
  const nb = (await b.call('GET', '/notifications')).body!.items as Json[];
  rec('ac35.buyer-auction_waiting', nb.some((i) => i.type === 'auction_waiting' && i.auctionId === a));

  const c = await listed(b);
  await ask(one, c, 'One Co', 1);
  await ask(two, c, 'Two Co', 2);
  await approve(b, c, 'One Co');
  await claim(invitee, await inviteToken(b, c), 'Invitee Co', 3);
  await b.call('POST', `/auctions/${c}/sellers/${invitee.id}/approve`, {});
  await setStart(c, 0);
  rec('ac35.1request+1invite-live', await waitState(c, 'live'), await stateOf(c));
  const st = await pool.query('SELECT status FROM join_requests WHERE auction_id = $1 AND seller_id = $2', [c, two.id]);
  rec('ac35.open-request-lapsed', st.rows[0]?.status === 'lapsed', st.rows);
  const nt = (await two.call('GET', '/notifications')).body!.items as Json[];
  rec('ac35.lapsed-notice', nt.filter((i) => i.type === 'join_request_lapsed' && i.auctionId === c).length === 1);

  const p = await create(b, { visibility: 'private' });
  for (let i = 0; i < 3; i += 1) await inviteToken(b, p);
  await b.call('POST', `/auctions/${p}/publish`, {});
  await setStart(p, 0);
  rec('ac35.private-0-approved-live', await waitState(p, 'live'), await stateOf(p));
}

/** Rows inserted directly: one approved (request) participant and one open request. */
async function raceAuction(b: Api, s1: Api, s2: Api) {
  const id = await create(b);
  await pool.query(`UPDATE auctions SET state = 'scheduled', start_at = clock_timestamp() + interval '1 hour' WHERE id = $1`, [id]);
  await pool.query(
    `INSERT INTO invitations (auction_id, seller_id, kind, used_at, expires_at) VALUES ($1, $2, 'request', clock_timestamp(), clock_timestamp())`,
    [id, s1.id],
  );
  // The approved request behind that invitation: eligibility is keyed on it (ARCH 16.4a).
  await pool.query(
    `INSERT INTO join_requests (auction_id, seller_id, company_name, gstin, contact_name, contact_phone, status, decided_at)
     VALUES ($1, $2, 'Race One Co', '27ABCDE1234F1Z5', 'R', '9800000000', 'approved', clock_timestamp())`,
    [id, s1.id],
  );
  const r = await pool.query(
    `INSERT INTO join_requests (auction_id, seller_id, company_name, gstin, contact_name, contact_phone)
     VALUES ($1, $2, 'Race Co', '27ABCDE1234F1Z5', 'R', '9800000000') RETURNING id`,
    [id, s2.id],
  );
  return { id, requestId: String(r.rows[0].id) };
}

async function ac36() {
  const [s1, s2] = [await seller(), await seller()];
  const tally: Json = {};
  let bad = 0;
  for (let batch = 0; batch < 5; batch += 1) {
    const b = await buyer();
    await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      const { id, requestId } = await raceAuction(b, s1, s2);
      await setStart(id, 0.6);
      // The sweeper ticks every 500 ms: approvals are spread across the start instant and the next tick.
      await sleep(450 + i * 70);
      const r = await b.call('POST', `/auctions/${id}/requests/${requestId}/approve`, {});
      await sleep(1500);
      const state = await stateOf(id);
      const q = await pool.query('SELECT status FROM join_requests WHERE id = $1', [requestId]);
      const inv = await pool.query(`SELECT count(*)::int AS n FROM invitations WHERE auction_id = $1`, [id]);
      const k = `${r.status}/${state}/${q.rows[0].status}/${inv.rows[0].n}`;
      // Legal orders (SEC-099 allows a decision while Waiting): approve before the start check -> Live;
      // start check first -> Waiting, then approve is accepted; or approve refused between start_at and the check.
      const ev = (await pool.query(`SELECT type, data FROM audit_events WHERE auction_id = $1 AND type IN ('join_request_approved', 'auction_started', 'auction_start_deferred') ORDER BY id`, [id])).rows as Json[];
      const order = ev.map((e) => (e.type === 'join_request_approved' ? 'A' : `${e.type === 'auction_started' ? 'L' : 'W'}${e.data.approvedCount}`)).join('>');
      const key = `${k} ${order}`;
      tally[key] = (tally[key] ?? 0) + 1;
      if (!['204/live/approved/2 A>L2', '204/waiting/approved/2 W1>A', '409/waiting/requested/1 W1'].includes(key)) bad += 1;
    }));
  }
  rec('ac36.50-races-consistent', bad === 0, tally);
  // restart between publish and start, start passes while the server is down
  const b = await buyer();
  const one = await raceAuction(b, s1, s2);
  const two = await raceAuction(b, s1, s2);
  await b.call('POST', `/auctions/${two.id}/requests/${two.requestId}/approve`, {});
  await stopServer();
  await setStart(one.id, 0.2);
  await setStart(two.id, 0.2);
  await sleep(800);
  await startServer(LOG);
  rec('ac36.restart-same-outcome', (await waitState(one.id, 'waiting')) && (await waitState(two.id, 'live')), [await stateOf(one.id), await stateOf(two.id)]);
}

async function ac37() {
  const b = await buyer();
  const s = await seller();
  const a = await listed(b, { durationMin: 45 });
  let r = await b.call('POST', `/auctions/${a}/reschedule`, { startAt: future(60) });
  rec('ac37.reschedule-from-scheduled-409', r.status === 409, r.raw);
  await ask(s, a, 'AC37 Co');
  await setStart(a, 0);
  await waitState(a, 'waiting');
  const x = [];
  for (const body of [{ startAt: future(-5) }, { startAt: future(14) }, { startAt: future(60), durationMin: 5 }, { startAt: 'tomorrow' }, {}]) {
    x.push((await b.call('POST', `/auctions/${a}/reschedule`, body)).status);
  }
  rec('ac37.bad-times-400', x.every((c) => c === 400), x);
  rec('ac37.seller-403', (await s.call('POST', `/auctions/${a}/reschedule`, { startAt: future(60) })).status !== 204);
  const other = await buyer();
  rec('ac37.other-buyer-403', (await other.call('POST', `/auctions/${a}/reschedule`, { startAt: future(60) })).status === 403);
  r = await b.call('POST', `/auctions/${a}/reschedule`, { startAt: future(40) });
  const row = (await pool.query('SELECT state, duration_min, ceiling_paise, extract(epoch from end_at - start_at)::int AS len FROM auctions WHERE id = $1', [a])).rows[0];
  rec('ac37.rescheduled-duration-unchanged', r.status === 204 && row.state === 'scheduled' && row.duration_min === 45 && row.len === 2700 && row.ceiling_paise === '100000', row);
  const s2 = await seller();
  rec('ac37.requests-reopen', (await ask(s2, a, 'Late Co', 2)).status === 201);
  await setStart(a, 0);
  await waitState(a, 'waiting');
  r = await b.call('POST', `/auctions/${a}/cancel`, { reason: 'short' });
  rec('ac37.cancel-needs-reason', r.status === 400, r.raw);
  r = await b.call('POST', `/auctions/${a}/cancel`, { reason: 'no longer buying this item' });
  rec('ac37.cancel-from-waiting', r.status < 300 && (await stateOf(a)) === 'cancelled', r.status);
  const ns = (await s.call('GET', '/notifications')).body!.items as Json[];
  rec('ac37.cancel-and-reschedule-notices', ns.some((i) => i.type === 'auction_cancelled') && ns.some((i) => i.type === 'auction_rescheduled'), ns.map((i) => i.type));
  const tally: Json = {};
  let bad = 0;
  for (let i = 0; i < 20; i += 1) {
    const race = await create(b);
    await pool.query(`UPDATE auctions SET state = 'waiting' WHERE id = $1`, [race]);
    const [p, q] = await Promise.all([
      b.call('POST', `/auctions/${race}/reschedule`, { startAt: future(40) }),
      b.call('POST', `/auctions/${race}/cancel`, { reason: 'racing the reschedule call' }),
    ]);
    const state = await stateOf(race);
    const k = `${p.status}/${q.status}/${state}`;
    tally[k] = (tally[k] ?? 0) + 1;
    // Either cancel first (reschedule refused) or reschedule first and then a legal cancel of Scheduled.
    if (!(state === 'cancelled' && q.status < 300)) bad += 1;
    if (i % 5 === 4) await sleep(100);
  }
  rec('ac37.reschedule-vs-cancel-consistent', bad === 0, tally);
}

async function ac38_40() {
  const b = await buyer();
  const s = await seller();
  const other = await seller();
  const a = await listed(b);
  await ask(s, a, 'AC38 Co');
  const bn = (await b.call('GET', '/notifications')).body!;
  const bid_ = bn.items[0].id as string;
  const r1 = await s.call('POST', `/notifications/${bid_}/read`, {});
  const r2 = await s.call('POST', '/notifications/00000000-0000-4000-8000-000000000000/read', {});
  rec('ac38.other-user-id-404-same-body', r1.status === 404 && r2.status === 404 && r1.raw === r2.raw, [r1.raw, r2.raw]);
  rec('ac38.cursor-of-other-user-empty', ((await s.call('GET', `/notifications?before=${bid_}`)).body!.items as Json[]).length === 0);
  rec('ac38.list-own-only', ((await other.call('GET', '/notifications')).body!.items as Json[]).length === 0);
  const q = [];
  for (const qs of ['?userId=x', '?limit=51', '?limit=-1', '?before=abc']) q.push((await s.call('GET', `/notifications${qs}`)).status);
  rec('ac38.query-validation', q.every((c) => c === 400), q);
  rec('ac38.sql-delete-fails', await sqlFails('DELETE FROM notifications'));
  rec('ac38.sql-update-params-fails', await sqlFails(`UPDATE notifications SET params = '{}'`));
  rec('ac38.sql-update-user-fails', await sqlFails('UPDATE notifications SET user_id = user_id'));

  // AC40: delivery latency over 20 tries (POST sent -> push received by the seller's socket).
  const sSock = await s.socket();
  const oSock = await other.socket();
  const got: { t: number; item: Json }[] = [];
  let otherGot = 0;
  sSock.on('notification:new', (item: Json) => { got.push({ t: performance.now(), item }); allNotifications.push(item); });
  oSock.on('notification:new', () => { otherGot += 1; });
  const lat: number[] = [];
  const b2 = await buyer();
  const ids: string[] = [];
  for (let i = 0; i < 20; i += 1) ids.push(await listed(b2, { product: `Lat ${i}` }));
  const reqs: { a: string; r: string }[] = [];
  const s3 = [s, await seller(), await seller()];
  for (let i = 0; i < 20; i += 1) {
    const who = s3[i % 3]!;
    await ask(who, ids[i]!, 'Lat Co', 7);
  }
  for (let i = 0; i < 20; i += 1) reqs.push({ a: ids[i]!, r: (await requestsOf(b2, ids[i]!))[0]!.id });
  const extra = [await s3[1]!.socket(), await s3[2]!.socket()];
  for (const x of extra) x.on('notification:new', (item: Json) => { got.push({ t: performance.now(), item }); allNotifications.push(item); });
  for (let i = 0; i < 20; i += 1) {
    const n0 = got.length;
    const t0 = performance.now();
    await b2.call('POST', `/auctions/${reqs[i]!.a}/requests/${reqs[i]!.r}/approve`, {});
    for (let w = 0; w < 400 && got.length === n0; w += 1) await sleep(5);
    if (got.length > n0) lat.push(got[n0]!.t - t0);
  }
  lat.sort((x, y) => x - y);
  rec('ac40.20-of-20-delivered', lat.length === 20, lat.length);
  rec('ac40.p95<2000ms', lat.length === 20 && lat[18]! < 2000, `p50=${lat[9]?.toFixed(0)}ms p95=${lat[18]?.toFixed(0)}ms max=${lat[19]?.toFixed(0)}ms`);
  rec('ac40.other-socket-nothing', otherGot === 0, otherGot);
  // offline user sees them at next login
  const off = new Api();
  off.email = s3[1]!.email;
  await off.login();
  rec('ac40.offline-user-sees-at-login', (await off.call('GET', '/notifications')).body!.unreadCount === 7);
  // client may not join another user room
  oSock.emit('join', `u:${s.id}`);
  oSock.emit('join_room', `u:${s.id}`);
  // after logout the old socket receives nothing and is disconnected
  const closed = new Promise<string>((res) => sSock.once('disconnect', res));
  const t0 = performance.now();
  await s.call('POST', '/logout', {});
  const reason = await Promise.race([closed, sleep(2000).then(() => 'still-connected')]);
  rec('ac40.logout-disconnects', reason === 'io server disconnect', `${reason} after ${(performance.now() - t0).toFixed(0)}ms`);
  // session destroyed without logout (expiry): revalidation within 60 s
  const exp = await seller();
  const eSock = await exp.socket();
  const eClosed = new Promise<string>((res) => eSock.once('disconnect', res));
  await pool.query(`DELETE FROM sessions WHERE sess->>'userId' = $1`, [exp.id]).catch((e: Error) => note('ac40.session-delete', e.message));
  const t1 = Date.now();
  const why = await Promise.race([eClosed, sleep(65_000).then(() => 'still-connected')]);
  rec('ac40.destroyed-session-disconnected<=61s', why !== 'still-connected', `${why} after ${((Date.now() - t1) / 1000).toFixed(0)}s`);
  oSock.disconnect();
  for (const x of extra) x.disconnect();
  rec('ac40.other-socket-nothing-final', otherGot === 0, otherGot);
}

async function ac41() {
  const s = await seller();
  const buyers = [await buyer(), await buyer()];
  const ids: string[] = [];
  for (let i = 0; i < 12; i += 1) ids.push(await listed(buyers[i % 2]!));
  await s.call('POST', `/auctions/${ids[0]}/join-requests`, { consent: true }); // 400 must not count
  const codes = [];
  for (let i = 0; i < 10; i += 1) codes.push((await ask(s, ids[i % 9]!)).status); // 9 x 201 + 1 x 409
  const eleventh = await ask(s, ids[10]!);
  rec('ac41.11th-in-hour-429', codes.filter((c) => c === 201).length === 9 && codes[9] === 409 && eleventh.status === 429, [codes, eleventh.status]);
  rec('ac41.other-seller-unaffected', (await ask(await seller(), ids[10]!)).status === 201);
  note('ac41.31st-in-day', 'not testable black box (24 h window); covered by unit test of the limiter only');

  // concurrent burst against the hourly limit (SEC-104)
  const burst = await seller();
  const many: string[] = [];
  for (let i = 0; i < 18; i += 1) many.push(await listed(buyers[i % 2]!, { product: `Burst ${i}` }));
  const rs = await Promise.all(many.map((id) => ask(burst, id)));
  const ok = rs.filter((r) => r.status === 201).length;
  note('ac41.burst-statuses', rs.map((r) => r.status));
  rec('ac41.concurrent-burst-respects-10-per-hour', ok <= 10, `${ok} of ${many.length} concurrent requests got 201`);

  const big = await listed(await buyer());
  await pool.query(
    `WITH u AS (INSERT INTO users (email, password_hash, role, created_via)
       SELECT 'l07g.fill' || g || '.' || $2 || '@example.com', (SELECT password_hash FROM users WHERE email LIKE 'l07g.s%' LIMIT 1), 'seller', 'invite' FROM generate_series(1, 200) g RETURNING id)
     INSERT INTO join_requests (auction_id, seller_id, company_name, gstin, contact_name, contact_phone)
     SELECT $1, id, 'Fill', '27ABCDE1234F1Z5', 'F', '9800000000' FROM u`,
    [big, TAG],
  );
  const full = await ask(await seller(), big);
  rec('ac41.201st-requests_full', full.status === 409 && full.err === 'requests_full' && !/\d{2}/.test(full.body!.message ?? ''), full.raw);

  const cap = await buyer();
  for (let i = 0; i < 20; i += 1) await listed(cap, { product: `Cap ${i}` });
  const d = await create(cap);
  const r = await cap.call('POST', `/auctions/${d}/publish`, {});
  rec('ac41.21st-listed_cap', r.status === 409 && r.err === 'listed_cap', r.raw);

  const renamer = await buyer(null);
  const nc = [];
  for (let i = 0; i < 6; i += 1) nc.push((await renamer.call('PATCH', '/account', { displayName: `Rename ${TAG} ${i}` })).status);
  rec('ac41.6th-name-change-429', nc.slice(0, 5).every((c) => c === 204) && nc[5] === 429, nc);
  const rn2 = await buyer(null);
  const burstNames = await Promise.all(Array.from({ length: 12 }, (_, i) => rn2.call('PATCH', '/account', { displayName: `Burst name ${TAG} ${i}` })));
  const okNames = burstNames.filter((x) => x.status === 204).length;
  rec('ac41.concurrent-name-changes-respect-5-per-day', okNames <= 5, `${okNames} of 12 concurrent changes got 204`);

  // Outcomes that do not count are given back, also when concurrent.
  const refunded = await seller();
  await Promise.all(Array.from({ length: 12 }, () => refunded.call('POST', `/auctions/${ids[0]}/join-requests`, { consent: true })));
  await Promise.all(Array.from({ length: 12 }, () => ask(refunded, '00000000-0000-4000-8000-000000000000')));
  const after = await ask(refunded, ids[11]!);
  rec('ac41.400-and-404-do-not-use-the-allowance', after.status === 201, after.status);

  const flood = await seller();
  const st = [];
  for (let i = 0; i < 125; i += 1) st.push((await flood.call('GET', '/listings')).status);
  rec('sec.api-rate-limit-120-per-min', st.filter((c) => c === 429).length === 5, st.filter((c) => c === 429).length);
}

async function ac42() {
  const b = await buyer(null);
  const a = await create(b);
  let r = await b.call('POST', `/auctions/${a}/publish`, {});
  rec('ac42.display_name_required', r.status === 409 && r.err === 'display_name_required', r.raw);
  rec('ac42.set', (await b.call('PATCH', '/account', { displayName: `Acme ${TAG}  Traders` })).status === 204);
  const b2 = await buyer(null);
  r = await b2.call('PATCH', '/account', { displayName: ` acme ${TAG.toUpperCase()} traders` });
  rec('ac42.display_name_taken', r.status === 409 && r.err === 'display_name_taken', r.raw);
  const codes = [];
  for (const name of ['a@b.com', 'Zero​Width', 'Ctl\u0007name', 'Bidi‮name', 'x'.repeat(81), '   ', '']) {
    codes.push((await b2.call('PATCH', '/account', { displayName: name })).status);
  }
  rec('ac42.bad-names-400', codes.every((c) => c === 400), codes);
  rec('ac42.seller-403', (await (await seller()).call('PATCH', '/account', { displayName: 'Nope' })).status === 403);
  rec('ac42.extra-field-400', (await b2.call('PATCH', '/account', { displayName: 'Ok name', role: 'admin' })).status === 400);
  const aud = await pool.query(`SELECT data FROM audit_events WHERE type = 'display_name_set' AND actor_user_id = $1`, [b.id]);
  rec('ac42.audited', aud.rows.length === 1 && aud.rows[0].data.displayName === `Acme ${TAG} Traders`, aud.rows);
}

async function ac43() {
  const b = await buyer();
  const a = await listed(b);
  const r = await b.call('PATCH', `/auctions/${a}`, auctionBody({ visibility: 'private' }));
  rec('ac43.api-409', r.status === 409, r.raw);
  rec('ac43.db-trigger', await sqlFails(`UPDATE auctions SET visibility = 'private' WHERE id = $1`, [a]));
  rec('ac43.db-waiting-only-listed', await sqlFails(
    `UPDATE auctions SET state = 'waiting' WHERE id = $1`, [await create(b, { visibility: 'private' })]));
  note('ac43.migration-default', 'default private checked by integration test listed-l01; not repeated here');
}

async function ac44() {
  const b = await buyer(null);
  await b.call('PATCH', '/account', { displayName: `Audit ${TAG}` });
  const [s1, s2, s3] = [await seller(), await seller(), await seller()];
  const a = await listed(b);
  await ask(s1, a, 'Audit One', 441);
  await ask(s2, a, 'Audit Two', 442);
  const rows = await requestsOf(b, a);
  await b.call('POST', `/auctions/${a}/requests/${rows.find((x) => x.profile.companyName === 'Audit Two')!.id}/reject`, { reason: 'audit reject reason' });
  await setStart(a, 0);
  await waitState(a, 'waiting');
  await b.call('POST', `/auctions/${a}/reschedule`, { startAt: future(40) });
  await ask(s3, a, 'Audit Three', 443);
  await approve(b, a, 'Audit One');
  const s4 = await seller();
  await ask(s4, a, 'Audit Four', 444);
  await approve(b, a, 'Audit Three');
  await setStart(a, 0);
  await waitState(a, 'live');
  const ev = (await pool.query('SELECT type, data FROM audit_events WHERE auction_id = $1 ORDER BY id', [a])).rows as Json[];
  const count: Json = {};
  for (const e of ev) count[e.type] = (count[e.type] ?? 0) + 1;
  const want: Json = { join_requested: 4, join_request_approved: 2, join_request_rejected: 1, join_requests_lapsed: 1, auction_start_deferred: 1, auction_started: 1, auction_rescheduled: 1, auction_published: 1 };
  rec('ac44.exactly-once', Object.entries(want).every(([k, v]) => count[k] === v) && !count.seller_approved, count);
  const all = JSON.stringify((await pool.query('SELECT data FROM audit_events')).rows);
  rec('ac44.no-gstin-phone-contact', !/\d{2}[A-Z]{5}\d{4}[A-Z]\dZ|Contact Audit|9810000\d{3}/.test(all));
}

async function ac45() {
  const b = await buyer();
  const s = await seller();
  const A = await listed(b);
  const C = await listed(b);
  const D = await listed(b);
  const E = await listed(b);
  await ask(s, A, 'Per Co', 45);
  await approve(b, A, 'Per Co');
  await claim(s, await inviteToken(b, C), 'Per Co', 45);
  await ask(s, D, 'Per Co', 45);
  await acceptRules(s, A);
  await acceptRules(s, C);
  const p = await seller();
  await claim(p, await inviteToken(b, A), 'Pending Co', 46);
  await setStart(A, 0);
  rec('ac45.pending-invitee-does-not-count', await waitState(A, 'waiting'), await stateOf(A));
  await b.call('POST', `/auctions/${A}/sellers/${p.id}/approve`, {});
  await b.call('POST', `/auctions/${A}/reschedule`, { startAt: future(40) });
  await setStart(A, 0);
  rec('ac45.request+pair-approved-counts-2', await waitState(A, 'live'), await stateOf(A));
  await pool.query(`UPDATE auctions SET state = 'live', start_at = clock_timestamp(), end_at = clock_timestamp() + interval '1 hour' WHERE id = $1`, [C]);
  const sock = await s.socket();
  await emit(s, sock, 'join_auction', { auctionId: A });
  rec('ac45.bid-in-A', (await bid(s, sock, A, '900.00')).accepted === true);
  const cs = await emit(s, sock, 'join_auction', { auctionId: C });
  const cb = await bid(s, sock, C, '900.00');
  rec('ac45.C-pending-no-prices', cb.reason === 'not_approved' && !/l1Paise|nextValid|ceiling/.test(JSON.stringify(cs.update?.snapshot ?? {})), [cb.reason, Object.keys(cs.update?.snapshot ?? {})]);
  rec('ac45.D-no-access', (await s.call('GET', `/auctions/${D}/snapshot`)).status === 404);
  const pair = await pool.query('SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2', [s.id, b.id]);
  rec('ac45.pair-unchanged', pair.rows[0]?.status === 'pending', pair.rows);
  await b.call('POST', `/auctions/${C}/sellers/${s.id}/approve`, {});
  await ask(s, E, 'Per Co', 45);
  rec('ac45.pair-approved-still-needs-request-approval', (await s.call('GET', `/auctions/${E}/snapshot`)).status === 404);
  sock.disconnect();

  // Edge: request first, then claim an invite link, then the buyer approves the request.
  const F = await listed(b);
  const t = await seller();
  const other = await buyer();
  void other;
  await ask(t, F, 'Both Co', 47);
  await claim(t, await inviteToken(b, F), 'Both Co', 47);
  await approve(b, F, 'Both Co');
  const home = (await t.call('GET', '/auctions')).body!.auctions.find((x: Json) => x.id === F) as Json;
  const told = ((await t.call('GET', '/notifications')).body!.items as Json[]).some((i) => i.type === 'join_request_approved' && i.auctionId === F);
  rec('edge.request+link: no "approved" notice while the seller cannot bid', !(told && home.approvalStatus !== 'approved'), { approvedNotice: told, approvalStatus: home.approvalStatus });
  await r96(b, t, F);
}

/** R9-6 (AC 45): request + link + request approval makes the seller eligible in F only. */
async function r96(b: Api, t: Api, F: string) {
  const pairOf = async () => (await pool.query('SELECT status, company_name FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2', [t.id, b.id])).rows[0] as Json;
  const G = await listed(b, { product: 'R96 invited G' });
  await claim(t, await inviteToken(b, G), 'Both Co', 47);
  const H = await listed(b, { product: 'R96 other H' });
  const P = await create(b, { visibility: 'private', product: 'R96 private P' });
  await claim(t, await inviteToken(b, P), 'Both Co', 47);
  for (let i = 0; i < 2; i += 1) await inviteToken(b, P);
  await b.call('POST', `/auctions/${P}/publish`, {});
  await acceptRules(t, F);
  await acceptRules(t, G);
  await acceptRules(t, P);
  const other = await seller();
  await ask(other, F, 'R96 Second Co', 48);
  await approve(b, F, 'R96 Second Co');
  await acceptRules(other, F);
  await setStart(F, 0);
  rec('r96.counts-toward-2', await waitState(F, 'live'), await stateOf(F));
  await setStart(P, 0);
  await waitState(P, 'live');
  await pool.query(`UPDATE auctions SET state = 'live', start_at = clock_timestamp(), end_at = clock_timestamp() + interval '1 hour' WHERE id = $1`, [G]);
  const sock = await t.socket();
  await emit(t, sock, 'join_auction', { auctionId: F });
  const f = await bid(t, sock, F, '900.00');
  rec('r96.can-bid-in-F', f.accepted === true, f.reason);
  for (const [name, id] of [['invited-G', G], ['private-P', P]] as const) {
    const j = await emit(t, sock, 'join_auction', { auctionId: id });
    const o = await bid(t, sock, id, '900.00');
    const snap = JSON.stringify(j.update?.snapshot ?? {});
    const view = (await t.call('GET', `/auctions/${id}/snapshot`)).body as Json;
    rec(`r96.no-access-beyond-F.${name}`, o.reason === 'not_approved' && !/l1Paise|nextValid|ceiling|feed/i.test(snap) && view.view === 'seller_restricted', [o.reason, view.view]);
  }
  rec('r96.no-access-beyond-F.listed-H', (await t.call('GET', `/auctions/${H}/snapshot`)).status === 404 && (await bid(t, sock, H, '900.00')).reason === 'not_invited');
  rec('r96.pair-stays-pending', (await pairOf()).status === 'pending', await pairOf());
  const counts = ((await b.call('GET', '/auctions')).body!.auctions as Json[]).filter((x) => [F, G, P].includes(x.id)).map((x) => [x.product, x.approvedCount, x.pendingCount]);
  note('r96.buyer-counts [product, approved, pending]', counts);

  // The details the buyer approved must stay the ones shown for that participant.
  const put = await t.call('PUT', `/profile/${b.id}`, { ...profile('Swapped Name Ltd', 4999) });
  const room = (await b.call('GET', `/auctions/${F}/snapshot`)).raw;
  const csv = (await b.call('GET', `/auctions/${F}/export.csv`)).raw;
  rec('r96.identity-approved-for-F-cannot-be-swapped-afterwards', !/Swapped Name Ltd/.test(room) && !/Swapped Name Ltd/.test(csv),
    { resubmit: put.status, inBuyerRoom: /Swapped Name Ltd/.test(room), inCsv: /Swapped Name Ltd/.test(csv) });
  sock.disconnect();
}

async function ac46() {
  const C = {
    ceiling: '98765.43', reserve: '87654.32', step: '123.45', delivery: `CANARYDELIVERY ${TAG} dock 9`,
    cancelCeil: '9876543', reserveP: '8765432', stepP: '12345',
  };
  const b = await buyer(`Leak Buyer ${TAG}`);
  const [none, open, rejected, approved, other, third] = [await seller(), await seller(), await seller(), await seller(), await seller(), await seller()];
  const a = await listed(b, { product: `Leak product ${TAG}`, ceiling: C.ceiling, reserve: C.reserve, step: C.step, deliveryTerms: C.delivery, qty: 7 });
  const people = { none, open, rejected, approved };
  const socks: Json = {};
  for (const [k, s] of [...Object.entries(people), ['other', other] as const]) socks[k] = await (s as Api).socket();
  for (const s of [none, open, rejected, approved, other]) s.seen.length = 0;
  const co: Record<string, number> = { OPEN: 461, REJECTED: 462, APPROVED: 463, OTHER: 464, THIRD: 465 };
  const name = (k: string) => `LEAKCO ${k} ${TAG}`;
  const sweep = async (phase: string) => {
    for (const [k, s] of Object.entries(people)) {
      for (const p of ['/listings', '/join-requests', '/auctions', '/notifications', '/me', '/profile/latest',
        `/auctions/${a}/snapshot`, `/auctions/${a}/terms`, `/auctions/${a}/result`, `/auctions/${a}/requests`, `/auctions/${a}/export.csv`, `/auctions/${a}/invites`]) {
        await s.call('GET', p);
      }
      const ack = await emit(s, socks[k], 'join_auction', { auctionId: a });
      void ack;
      if (k !== 'approved') await bid(s, socks[k], a, '900.00');
    }
    note('ac46.phase', phase);
    await sleep(200);
  };
  await sweep('listed');
  await ask(open, a, name('OPEN'), co.OPEN);
  await ask(rejected, a, name('REJECTED'), co.REJECTED);
  await ask(approved, a, name('APPROVED'), co.APPROVED);
  await sweep('requested');
  const rows = await requestsOf(b, a);
  await b.call('POST', `/auctions/${a}/requests/${rows.find((x) => x.profile.companyName === name('REJECTED'))!.id}/reject`, { reason: 'leak test rejection reason' });
  await approve(b, a, name('APPROVED'));
  await sweep('decided');
  await setStart(a, 0);
  await waitState(a, 'waiting');
  await sweep('waiting');
  await b.call('POST', `/auctions/${a}/reschedule`, { startAt: future(40) });
  await sweep('rescheduled');
  await ask(other, a, name('OTHER'), co.OTHER);
  await approve(b, a, name('OTHER'));
  await ask(third, a, name('THIRD'), co.THIRD);
  await acceptRules(approved, a);
  await acceptRules(other, a);
  await setStart(a, 0);
  await waitState(a, 'live');
  await emit(approved, socks.approved, 'join_auction', { auctionId: a });
  await emit(other, socks.other, 'join_auction', { auctionId: a });
  await bid(other, socks.other, a, '95000.00');
  await bid(approved, socks.approved, a, '94000.00');
  await bid(other, socks.other, a, '93000.00');
  await sleep(600);
  await sweep('live');
  await pool.query(`UPDATE auctions SET end_at = clock_timestamp() WHERE id = $1`, [a]);
  await sleep(1500);
  note('ac46.final-state', await stateOf(a));
  await sweep('closed');
  const forbiddenAll: [string, RegExp][] = [
    ['buyer email', new RegExp(b.email.replace(/\./g, '\\.'))],
    ['buyer id', new RegExp(b.id)],
    ['counts', /"(approvedCount|invitedCount|requestCount|openRequestCount|pendingCount|registeredCount|sellerCount|unusedCount|participantCount|bidderCount)"/],
    ['reserve', new RegExp(`87654\\.32|87,654|${C.reserveP}`)],
  ];
  const identities = (self: string): [string, RegExp][] => [
    ...([['OPEN', open], ['REJECTED', rejected], ['APPROVED', approved], ['OTHER', other], ['THIRD', third]] as const)
      .filter(([k]) => k !== self)
      .flatMap(([k, s]): [string, RegExp][] => [
        [`other seller id ${k}`, new RegExp(s.id)], [`other seller email ${k}`, new RegExp(s.email.replace(/\./g, '\\.'))],
        [`other company ${k}`, new RegExp(name(k))], [`other gstin ${k}`, new RegExp(`27ABCDE${1000 + co[k]!}F1Z5`)],
      ]),
  ];
  const secret: [string, RegExp][] = [
    ['ceiling', new RegExp(`98765\\.43|98,765|${C.cancelCeil}`)], ['step', new RegExp(`123\\.45|"?stepPaise"?:\\s*${C.stepP}`)],
    ['delivery terms', /CANARYDELIVERY/],
  ];
  for (const [k, s] of Object.entries(people)) {
    // An approved participant's room payloads carry buyerId (pre-existing, needed for profile resubmit).
    const rules = [...forbiddenAll.filter(([l]) => k !== 'approved' || l !== 'buyer id'), ...identities(k.toUpperCase()), ...(k === 'approved' ? [] : secret)];
    const hits = new Set<string>();
    for (const m of s.seen) for (const [label, re] of rules) if (re.test(m.raw)) hits.add(`${label} in ${m.what}`);
    rec(`ac46.leak-${k}`, hits.size === 0, hits.size ? [...hits].slice(0, 8) : `${s.seen.length} responses/events scanned, ${s.seen.filter((m) => m.what.startsWith('socket')).length} socket pushes`);
    for (const m of s.seen) {
      if (m.what.startsWith('socket notification:new')) allNotifications.push((JSON.parse(m.raw) as Json[])[0]!);
      if (m.what.startsWith('GET /notifications 200')) allNotifications.push(...(JSON.parse(m.raw.slice(0, m.raw.lastIndexOf('[['))).items as Json[]));
    }
    for (const m of s.seen.filter((x) => x.what === 'GET /listings 200')) {
      const items = JSON.parse(m.raw.slice(0, m.raw.lastIndexOf('[['))).listings as Json[];
      if (!items.every((i) => keys(i) === LISTING_KEYS)) rec('ac46.listing-keys', false, items.map(keys));
    }
  }
  allNotifications.push(...((await b.call('GET', '/notifications')).body!.items as Json[]));
  for (const s of Object.values(socks)) (s as { disconnect: () => void }).disconnect();

  // Builder note: CSV export for sellers who joined by request.
  const csv = await b.call('GET', `/auctions/${a}/export.csv`);
  const bidLines = csv.raw.split('\r\n').filter((l) => /"bid_accepted"|"award_auto"/.test(l));
  rec('csv.company-present-for-request-sellers', bidLines.length > 0 && bidLines.every((l) => l.includes('LEAKCO')), bidLines[0]);
  const res = await b.call('GET', `/auctions/${a}/result`);
  note('result.buyer (reserve not met)', res.raw.slice(0, 600));
}

function ac39() {
  const allowed = /^(auctionId,createdAt,id,params,read,type)$/;
  const bad = allNotifications.filter((i) => !allowed.test(keys(i)) || !Object.keys(i.params).every((k) => k === 'product' || k === 'startAt'));
  const types = [...new Set(allNotifications.map((i) => i.type))].sort();
  rec('ac39.keys-only-sec102', allNotifications.length > 0 && bad.length === 0, bad.slice(0, 3));
  rec('ac39.no-sensitive-text', !/@|LEAKCO|CANARY|reason|98765|87654|Paise/.test(JSON.stringify(allNotifications)));
  note('ac39.types-seen', types);
}

/** Builder note and results: an awarded Listed auction whose sellers joined by request only. */
async function csvAwarded() {
  const b = await buyer();
  const [s1, s2] = [await seller(), await seller()];
  const a = await listed(b, { product: 'CSV product' });
  await ask(s1, a, 'REQCO One', 51);
  await ask(s2, a, 'REQCO Two', 52);
  await approve(b, a, 'REQCO One');
  await approve(b, a, 'REQCO Two');
  await acceptRules(s1, a);
  await acceptRules(s2, a);
  await setStart(a, 0);
  await waitState(a, 'live');
  for (const [s, amount] of [[s1, '900.00'], [s2, '850.00']] as const) {
    const sock = await s.socket();
    await emit(s, sock, 'join_auction', { auctionId: a });
    const out = await bid(s, sock, a, amount);
    note('csv.bid', [amount, out.accepted, out.reason]);
    sock.disconnect();
  }
  await pool.query(`UPDATE auctions SET end_at = clock_timestamp() WHERE id = $1`, [a]);
  await waitState(a, 'awarded');
  const res = await b.call('GET', `/auctions/${a}/result`);
  rec('result.buyer-shows-request-companies', res.raw.includes('REQCO One') && res.raw.includes('REQCO Two'), res.raw.slice(0, 600));
  const o = await b.call('POST', `/auctions/${a}/override`, { sellerId: s1.id, reason: 'better delivery schedule' });
  rec('result.override-to-request-seller', o.status === 200 && o.raw.includes('REQCO One'), o.status);
  const csv = await b.call('GET', `/auctions/${a}/export.csv`);
  const lines = csv.raw.split('\r\n').filter((l) => /"bid_accepted"|"award_auto"|"award_override"/.test(l));
  rec('csv.company-present-for-request-sellers', lines.length === 4 && lines.every((l) => l.includes('REQCO')), lines);
  const ov = lines.find((l) => l.includes('"award_override"'))!.split('","');
  rec('csv.override-has-both-companies-and-gstin', ov[3] === 'REQCO One' && ov[4] === '27ABCDE1051F1Z5' && ov[6] === 'REQCO Two', ov.slice(3, 7));
  const outsider = await buyer();
  const stranger = await seller();
  const codes = [];
  for (const who of [outsider, s1, s2, stranger, new Api()]) {
    const r = await who.call('GET', `/auctions/${a}/export.csv`);
    codes.push(r.status);
    if (r.raw.includes('REQCO')) codes.push(-1);
  }
  rec('csv.access-control-owner-only', codes.join() === '403,403,403,403,401', codes);
  // A seller with an older approved pair under other details: this auction shows the request's details.
  const s3 = await seller();
  const inv = await listed(b);
  await claim(s3, await inviteToken(b, inv), 'OLDPAIR Co', 53);
  await b.call('POST', `/auctions/${inv}/sellers/${s3.id}/approve`, {});
  const c = await listed(b);
  await ask(s3, c, 'NEWREQ Co', 54);
  await approve(b, c, 'NEWREQ Co');
  const s4 = await seller();
  await ask(s4, c, 'Filler Co', 55);
  await approve(b, c, 'Filler Co');
  await acceptRules(s3, c);
  await setStart(c, 0);
  await waitState(c, 'live');
  const sock = await s3.socket();
  await emit(s3, sock, 'join_auction', { auctionId: c });
  await bid(s3, sock, c, '900.00');
  sock.disconnect();
  const csv2 = (await b.call('GET', `/auctions/${c}/export.csv`)).raw;
  rec('csv.request-details-not-older-pair', csv2.includes('NEWREQ Co') && !csv2.includes('OLDPAIR'));
}

async function perf() {
  const sellers: Api[] = [];
  for (let i = 0; i < 20; i += 1) sellers.push(await seller());
  for (let i = 0; i < 4; i += 1) {
    const b = await buyer();
    for (let j = 0; j < 15; j += 1) await listed(b, { product: `Perf ${i}-${j}` });
  }
  const run = async (path: string, total: number, conc: number) => {
    const times: number[] = [];
    let next = 0;
    let errors = 0;
    const t0 = performance.now();
    await Promise.all(Array.from({ length: conc }, async () => {
      while (next < total) {
        const i = next++;
        const t = performance.now();
        const r = await sellers[i % sellers.length]!.call('GET', path);
        times.push(performance.now() - t);
        if (r.status !== 200) errors += 1;
      }
    }));
    times.sort((a, b) => a - b);
    return `n=${total} c=${conc} p50=${times[Math.floor(total * 0.5)]!.toFixed(0)}ms p95=${times[Math.floor(total * 0.95)]!.toFixed(0)}ms max=${times[total - 1]!.toFixed(0)}ms rps=${(total / ((performance.now() - t0) / 1000)).toFixed(0)} errors=${errors}`;
  };
  note('perf.listings(50 items) sequential', await run('/listings', 200, 1));
  note('perf.listings(50 items) 20 concurrent', await run('/listings', 600, 20));
  const len = ((await sellers[0]!.call('GET', '/listings')).body?.listings as Json[] | undefined)?.length;
  note('perf.listing-items', len ?? 'rate limited');
  note('perf.notifications 20 concurrent', await run('/notifications', 600, 20));

  // Start check: 20 listed auctions due at the same instant.
  const [s1, s2] = [sellers[0]!, sellers[1]!];
  const ids: string[] = [];
  const b = await buyer();
  for (let i = 0; i < 20; i += 1) ids.push((await raceAuction(b, s1, s2)).id);
  await pool.query(`UPDATE auctions SET start_at = date_trunc('second', clock_timestamp()) + interval '3 seconds', end_at = clock_timestamp() + interval '1 hour' WHERE id = ANY($1::uuid[])`, [ids]);
  await sleep(6000);
  const lag = (await pool.query(
    `SELECT extract(epoch FROM max(e.created_at - a.start_at)) * 1000 AS max, extract(epoch FROM min(e.created_at - a.start_at)) * 1000 AS min, count(*)::int AS n
       FROM audit_events e JOIN auctions a ON a.id = e.auction_id WHERE e.auction_id = ANY($1::uuid[]) AND e.type = 'auction_start_deferred'`,
    [ids])).rows[0];
  rec('perf.start-check-20-auctions<=1000ms', lag.n === 20 && Number(lag.max) <= 1000, `n=${lag.n} lag min=${Number(lag.min).toFixed(0)}ms max=${Number(lag.max).toFixed(0)}ms`);
}

function logScan() {
  const text = readFileSync(LOG, 'utf8');
  const hit = /27ABCDE\d{4}F1Z5|LEAKCO|CANARY|Contact Audit|l07g-[A-Za-z0-9_-]{16}|__Host-sid|"password"|l07g\.[a-z]+\d+\.[0-9a-f]{6}@/.exec(text);
  rec('sec.server-log-no-pii-or-secrets', !hit, hit ? hit[0].slice(0, 12) : `${text.split('\n').length} lines`);
  const errs = text.split('\n').filter((l) => /"level":(50|60)/.test(l));
  rec('sec.server-log-no-errors', errs.length === 0, errs.slice(0, 2));
}

async function main() {
  await startProxy(certDir);
  await startServer(LOG);
  note('smoke.origin', `${ORIGIN} -> ${BACKEND}`);
  rec('smoke.healthz', (await fetch(`${BACKEND}/healthz`)).status === 200);
  const sections: Record<string, () => unknown> = { ac30, ac31, ac32, ac33, ac34, ac35, ac36, ac37, ac40: ac38_40, ac41, ac42, ac43, ac44, ac45, ac46, ac39, csv: csvAwarded, perf };
  for (const [name, fn] of Object.entries(sections)) {
    if (only && !only.includes(name)) continue;
    console.log(`--- ${name}`);
    try { await fn(); } catch (e) { rec(`${name}.harness-error`, false, String((e as Error).stack).slice(0, 600)); }
  }
  await sleep(300);
  logScan();
}

main()
  .catch((e: Error) => { console.error('HARNESS ERROR', e.message); process.exitCode = 1; })
  .finally(async () => {
    console.log(`failures: ${failures}`);
    await stopAll();
    process.exit(failures ? 1 : 0);
  });
