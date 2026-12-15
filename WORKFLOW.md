# Reverse Auction Engine (Dippr): Workflow

A buyer invites suppliers to a live, timed reverse auction. The price only goes down, and the lowest valid bid at close wins.

**Stack:** Node 24, Express 5, Socket.IO, PostgreSQL 17 (`pg`), React 19 + Vite, zod, argon2, pino. Money is whole paise. Times come from the database clock.

---

## 1. Actors

| Actor | Can do | Sees |
|---|---|---|
| **Buyer** | Create, publish, cancel auctions. Invite and approve suppliers. Override the award. Export history. | Every bidder's identity and every bid, the reserve price. |
| **Seller (supplier)** | Join through an invite link, or request to join a Listed auction. Accept the rules and bid. | Only their own bids, their rank and the lowest price (L1). Never other suppliers' identities, never the reserve. |
| **System (sweeper)** | Starts and closes auctions on time. Makes the automatic award. | n/a |

---

## 2. Architecture at a glance

```
 Browser (React)                         Server (Express + Socket.IO)                     PostgreSQL
 ───────────────                         ───────────────────────────                     ──────────
 pages/setup  ── HTTP /api ───────────►  api/routes/*  ──► engine/*  ──────────────────►  tables
 pages/live   ── Socket.IO ───────────►  realtime/index  ──► engine/bid                  (insert-only
 pages/result ── HTTP /api ───────────►  engine/snapshot|result|export                    audit trail)
        ▲                                      │
        └──── auction:update / notification:new ◄── realtime/broadcast (after commit)
                                               ▲
                                    sweeper.ts every 500 ms: startIfDue / closeIfDue
```

- `src/shared/`: types, zod schemas, money, and the **pure rules** (`rules.ts`) used by both sides.
- `src/server/engine/`: all auction logic (`bid`, `close`, `cancel`, `override`, `snapshot`, `result`, `export`). Callable without HTTP.
- `src/server/api/routes/`: 35 HTTP endpoints. Bidding goes over WebSocket, not HTTP.
- `src/server/auth/`: argon2 passwords, Postgres-backed sessions, role guards, rate limits.

---

## 3. Auction lifecycle (state machine)

```
              publish                      start_at reached (sweeper)                 end_at reached (sweeper)
   draft ───────────────► scheduled ─────────────────────────────► live ───────────────────────────────► awarded
     │                       │   │                                  │  ▲                                  no_bids
     │                       │   └─ Listed, < 2 approved ─► waiting │  │ accepted bid with L1 change      reserve_not_met
     │                       │                                  │   │  └─ in last 2 min extends end_at
     └───────────────────────┴──────────── cancel (reason ≥ 10 chars) ─┴──► cancelled
```

| State | Meaning |
|---|---|
| `draft` | Buyer is editing. Needs a future start. |
| `scheduled` | Published, waiting for `start_at`. |
| `waiting` | **Listed auctions only:** start time arrived with fewer than 2 approved suppliers. Buyer reschedules (start must be more than 15 minutes ahead) or cancels. |
| `live` | Bidding open. Private auctions go live at start; a bid after `start_at` can also promote a Private one (lazy start). |
| `awarded` / `no_bids` / `reserve_not_met` | Final states, decided at close. "Closed" is transient and never stored. |
| `cancelled` | Buyer cancelled; reason stored. |

Sellers never see `no_bids` or `reserve_not_met`. Both appear as `closed_no_winner`, so the reserve is not revealed.

---

## 4. End-to-end flow

### Phase A: Accounts
1. **Sign up** (`POST /api/signup`) as buyer or seller, with a password of 12+ characters. Sign-ups are capped per IP and globally. Passwords are checked against a common-password list.
2. **Log in** (`POST /api/login`). A `sid` session cookie is set. Failed logins are limited to 5 per email and 20 per IP per 15 minutes.
3. Every state-changing request needs `Origin` and `Content-Type: application/json` headers (CSRF protection).

### Phase B: Buyer sets up the auction
1. `POST /auctions` creates a **draft**: product, quantity, unit, delivery terms, ceiling price, optional reserve, bid step, start time, duration, and visibility (`private` or `listed`). Visibility cannot be changed afterwards (DB trigger).
2. `PATCH /auctions/:id` edits the draft.
3. **Invite suppliers (Private).**
   - `POST /auctions/:id/invites` creates a single-use link `/invite/<token>`, shown only once. Links can be revoked and they expire.
   - The supplier opens the link and either signs up (`/invites/:token/accept`) or claims it with an existing seller account (`/invites/:token/claim`).
   - The supplier enters company name, GSTIN, contact name and phone.
4. **Join requests (Listed).** The auction appears in `GET /listings`. Sellers send `POST /auctions/:id/join-requests`, and the buyer approves or rejects each one. Open requests **lapse** when the auction starts.
5. **Buyer approves each supplier** (`/sellers/:sid/approve`, or `/requests/:requestId/approve`). Only approved suppliers can bid. Rejections need a reason.
6. **Publish** (`POST /auctions/:id/publish`). A Private auction needs at least 3 invited suppliers, and the buyer confirms if fewer than 3 are approved. The start time must still be in the future.
7. **Each supplier reads the rules and accepts them** (`GET /terms`, `POST /accept-rules`). The accepted T&C version is recorded. A bid is rejected as `rules_not_accepted` without it.

### Phase C: Live bidding (WebSocket)
1. Browser connects to Socket.IO. The handshake needs a valid session and a matching `Origin`. Sessions are re-validated every 60 seconds and logout drops the sockets.
2. `join_auction` puts the socket in a server-chosen room: the buyer room, or a private per-seller room. It returns a filtered snapshot.
3. `place_bid { auctionId, amount, requestId (uuid), confirmedUnusual }` is rate-limited per socket.
4. The engine runs one transaction (`engine/bid.ts`):
   1. **Lock the auction row** (`FOR UPDATE`). Bids, close, cancel and override are serialised on it.
   2. **Idempotency:** a repeated `requestId` returns the stored outcome. A `requestId` reused by someone else is rejected as `request_id_reused`.
   3. **Eligibility:** invited → approved → rules accepted → state and timing, read against the DB clock.
   4. **Price rules** (`shared/rules.ts`):
      | Rule | Reject reason |
      |---|---|
      | Bid above the ceiling | `above_ceiling` |
      | Not at least one step below own best bid | `own_step` |
      | Equal to the current lowest bid (L1) | `equals_l1` |
      | Below L1 but by less than one step | `l1_step` |
      | More than 10% below L1 and not confirmed | `needs_confirmation` |
      On a price rejection the reply includes `nextValidPaise`.
   5. **Accept:** insert into `bids`, upsert `participants` (own best), update `auctions.l1_bid_id` and `seq`, and write the audit event `bid_accepted`.
   6. **Anti-sniping:** if the bid takes L1 with less than 2 minutes left, the end time moves out by 2 minutes, at most 10 times (`auction_extended` audit event).
   7. Store the outcome in `bid_requests` and commit.
5. After commit, `onCommit` triggers `realtime/broadcast`, which sends `auction:update` to each room with a snapshot built for that recipient (allow-list builders, never raw rows).
6. Rank = lowest amount, then earlier lock sequence (no ties).

### Phase D: Close and award
1. The **sweeper** runs every 500 ms and at startup, and finds `scheduled` auctions past `start_at` and `live` auctions past `end_at`.
2. `startIfDue` moves Scheduled to Live. For Listed it counts approved suppliers (at least 2 means Live, otherwise Waiting plus a buyer notification), and lapses open join requests.
3. `closeIfDue` (locked, with the DB clock):
   - picks L1 (lowest `best_paise`, then lowest `best_seq`)
   - resolves the end state: no bids → `no_bids`; best above reserve → `reserve_not_met`; otherwise → `awarded` (equal to reserve counts as awarded)
   - inserts an **automatic award**, sets `closed_at` and a **24-hour override deadline**, and writes `auction_closed` and `award_auto` audit events
4. After a server restart, overdue auctions close on the first tick. `end_at` is never rewritten by the sweeper.

### Phase E: Result, override, export
- `GET /auctions/:id/result` returns different views. The buyer gets the winner, amount and full standings. The seller gets won/lost, their rank and whether they bid.
- **Override** (`POST /auctions/:id/override`), once only, within 24 hours of close:
  - the auction must be `awarded` and not already overridden
  - the reason must be at least 10 characters
  - the target must be a different, approved participant with a bid
  - the target's best bid must not be above the reserve
  - a new `override` row is inserted into `awards`. The original award is never modified (`award_override` audit event).
- `GET /auctions/:id/export.csv` downloads the audit history.
- **Cancel** (`POST /auctions/:id/cancel`): allowed in draft, scheduled, live and waiting, but not once `end_at` has passed. Listed auctions notify their suppliers (the reason is never sent).

### Phase F: Notifications
In-app notifications are stored with dedupe keys in the `notifications` table and pushed live (`notification:new`, `notification:read`). They cover join requests received/approved/rejected/lapsed, an auction waiting, and an auction cancelled.

---

## 5. Data model (migrations 001 to 006)

| Table | Purpose |
|---|---|
| `users`, `sessions` | Accounts and server-side sessions (`connect-pg-simple`). |
| `seller_profiles` | Company details per seller and buyer, with approval status. Locked against edits by trigger. |
| `auctions` | Terms, ceiling, reserve, step, schedule, state, `seq`, `l1_bid_id`, `ext_count`, override fields. |
| `invitations` | Single-use invite links per auction. |
| `join_requests` | Listed-auction requests. Final once decided. |
| `bids` | **Insert-only.** Every accepted bid. |
| `participants` | Each seller's best bid per auction (rank source). |
| `bid_requests` | **Insert-only.** Idempotency store for bid outcomes. |
| `awards` | **Insert-only.** Auto and override awards. |
| `audit_events` | **Insert-only.** The audit trail. |
| `notifications` | In-app notifications. |

Two DB roles: `auction_owner` (runs migrations) and `auction_app` (the server). `auction_app` cannot modify or delete the insert-only tables.

---

## 6. Security and integrity (how it holds together)

- **One lock order:** the auction row is always locked first, then everything else is read and written. A race between a bid, a close, a cancel and an override has exactly one winner.
- **DB clock, not client or app clock**, read after taking the lock.
- **Filtered views:** snapshots and results are built from allow-lists per role. Sellers never receive the reserve or other suppliers' identities.
- **404 instead of 403** where existence would leak (for example an unknown auction looks like "not invited").
- **Hardening:** Helmet with a strict CSP, 32 KB body limit, per-user and per-IP rate limits, zod validation on all input, secure cookies and an absolute session timeout, pino logs with ids only (no personal data).
- **Production mode** requires `NODE_ENV=production` and an https `APP_ORIGIN`. The local demo uses `npm run dev`.

---

## 7. Developer workflow

| Step | Command |
|---|---|
| One-time DB and roles setup | `scripts/setup-roles.sql` (see README for Windows and macOS/Linux steps) |
| Create tables | `npm run migrate` |
| Dev servers (API :3000, web :5173) | `npm run dev` |
| Demo data (buyer, draft auction, 3 invite links) | `npm run demo:seed` |
| Run a full demo auction cycle | `npm run demo:cycle` |
| Create a buyer / reset a password | `npm run seed:buyer`, `npm run reset-password` |
| Check code | `npm run lint`, `npm run typecheck`, `npm test` |
| Production build | `npm run build`, then `npm start` |

**CI (`.github/workflows/ci.yml`):** lint, typecheck and build; unit and integration tests against Postgres (fails if any test is skipped); `npm audit`, gitleaks and Semgrep; and a CycloneDX SBOM. Dependabot keeps dependencies current.

**Tests:** `tests/unit` covers the pure rules, money, auth and view formatting. `tests/integration` covers bidding concurrency, close/cancel, override, realtime, listed auctions, notifications, abuse caps and the DB role permissions.

---

## 8. Demo walkthrough (short form)
1. `npm run demo:seed` prints a buyer login and 3 invite links.
2. The buyer logs in at `/login` and sees the draft auction.
3. Each supplier opens an invite link in a separate browser profile and onboards.
4. The buyer **publishes** the auction, then **approves** each supplier.
5. Suppliers accept the rules. At `start_at` the sweeper makes the auction Live.
6. Suppliers bid, and the buyer watches live. L1 changes in the last 2 minutes extend the clock.
7. At close the system awards the lowest valid bid. The buyer can override within 24 hours and export the CSV.
