# Interview prep: Dippr (Reverse Auction Engine)

Answers are based on the code in this repository. Where something is only planned or does not exist, it says so. Do the same in the interview.

## 1. The 60-second pitch

"Dippr is a web app for reverse auctions. A buyer invites suppliers, and they compete live by lowering their price. The lowest valid bid at closing time wins. It is a React frontend and a Node.js backend with PostgreSQL. The hard part is fairness: many sellers bidding at the same moment must get one correct order, and no seller may see another seller's identity. I handle the first with a database row lock and the second by building a different filtered response for each user."

## 2. Frontend, backend and how they talk

**Frontend** (`src/web/`): a React single-page app built by Vite. react-router switches screens, and the CSS is hand written. It displays data and sends requests. It never decides who is winning.

**Backend** (`src/server/`): one Node.js process.
- `api/`: Express routes (the HTTP API)
- `realtime/`: Socket.IO (live updates)
- `engine/`: bid, close, cancel, override, snapshot
- `auth/`: passwords, sessions, permissions, rate limits
- `sweeper.ts`: a timer that opens and closes auctions every 500 ms

**Shared** (`src/shared/`): types, validation schemas, money handling and auction rules.

They talk in two ways:

| | HTTP (REST-style JSON) | WebSocket (Socket.IO) |
|---|---|---|
| Used for | login, create, invite, approve, results | joining a live room, bidding, live updates |
| Who starts | browser only | either side |
| Why | simple request and response | the server must push price changes at once |

Both use the same session cookie. The browser calls the API through one small helper, `src/web/api.ts`.

## 3. Tech stack and why

| Tech | Why | Alternative, and why not |
|---|---|---|
| TypeScript | one language on both sides, shared types | plain JavaScript: mistakes appear only at runtime |
| Node.js 24 | handles many open connections well | Java or Python would also work; Node keeps one language |
| Express 5 | small, well known | Next.js: server rendering is not needed here |
| Socket.IO | reconnection, rooms and acknowledgements built in | raw WebSocket: write those yourself. SSE: one direction only |
| React + Vite | fast to build an interactive UI | Angular: heavier for this size |
| PostgreSQL | transactions and row locks | see section 5 |
| `pg` with hand-written SQL | the locking is visible in the code | an ORM can hide what is locked and when |
| zod | validates every input | hand-written checks are easy to miss |
| argon2id | modern password hashing | bcrypt is acceptable; argon2id also costs memory to attack |
| Server sessions | can be revoked immediately | JWT is hard to revoke before it expires |
| vitest, Playwright | unit, integration and browser tests | Jest and Cypress would also work |

No Redis or queue, on purpose: there is only one server instance.

## 4. APIs

### How many, and where

**25 HTTP endpoints under `/api`**, 1 health check (`/healthz`), and **3 socket events**. Files are in `src/server/api/`.

| File | Endpoint | Send | Get back |
|---|---|---|---|
| auth | `POST /login` | email, password | id, email, role + cookie |
| auth | `POST /logout` | `{}` | 204 (no body) |
| auth | `GET /me` | cookie | id, email, role |
| signup | `POST /signup` | email, password, role, acceptNotice | 201, user + cookie |
| auctions | `GET /auctions` | cookie | your list (differs for buyer and seller) |
| auctions | `POST /auctions` | the auction fields | 201, `{id}` |
| auctions | `PATCH /auctions/:id` | new fields or start time (draft only) | 204 |
| auctions | `POST /auctions/:id/publish` | `{}` | 204 |
| auctions | `GET /auctions/:id/terms` | cookie | rules and terms text |
| auctions | `POST /auctions/:id/accept-rules` | tcVersion | 204 |
| invites | `POST /auctions/:id/invites` | label?, replaces? | id, url (shown once), expiresAt |
| invites | `GET /auctions/:id/invites` | cookie | links with their status |
| invites | `POST /auctions/:id/invites/:inviteId/revoke` | `{}` | 204 |
| invites | `GET /invites/:token` | token (no login) | buyer name, product, qty, dates |
| invites | `POST /invites/:token/accept` | email, password, profile, consent | user + cookie |
| invites | `POST /invites/:token/claim` | profile, consent (logged-in seller) | user |
| sellers | `GET /profile/latest` | cookie | your last company details |
| sellers | `PUT /profile/:buyerId` | corrected company details | 204 |
| sellers | `POST /auctions/:id/sellers/:sid/approve` | `{}` | 204 |
| sellers | `POST /auctions/:id/sellers/:sid/reject` | reason | 204 |
| cancel | `POST /auctions/:id/cancel` | reason | success status |
| snapshots | `GET /auctions/:id/snapshot` | cookie | current state, filtered for you |
| results | `POST /auctions/:id/override` | sellerId, reason | success status |
| results | `GET /auctions/:id/result` | cookie | outcome |
| results | `GET /auctions/:id/export.csv` | cookie | CSV of bids and awards |

| Socket event | Direction | Payload | Result |
|---|---|---|---|
| `join_auction` | browser to server | `{auctionId}` | `{ok, update}` |
| `place_bid` | browser to server | see below | accepted or rejected |
| `auction:update` | server to browser | `{seq, serverTime, snapshot}` | pushed, no reply |

### Example payloads (learn these two)

Create an auction:
```json
{ "product": "Steel rods 12mm", "qty": 500, "unit": "kg",
  "deliveryTerms": "Delivered to Pune", "ceiling": "70.00",
  "reserve": "65.00", "step": "0.50",
  "startAt": "2026-12-10T10:00:00+05:30", "durationMin": 10 }
```

Place a bid:
```json
{ "auctionId": "<uuid>", "amount": "68.50",
  "requestId": "<uuid v4>", "confirmedUnusual": false }
```
Accepted: `{ "accepted": true, "seq": 7, "serverTime": "...", "amountPaise": 6850 }`

Rejected: `{ "accepted": false, "reason": "l1_step", "serverTime": "...", "nextValidPaise": 6850 }`

Money goes in as a rupee string and is stored as whole paise, because decimals in floating point give rounding errors.

### How an API gets data

For `GET /api/auctions/:id/snapshot`:
1. Origin check (only for requests that change data), session lookup, 12-hour timeout, rate limit
2. Permission check: do you own this auction, or did you accept an invite to it?
3. Read the data in one consistent transaction
4. Build the response by copying only the fields your role may see
5. Return JSON

### Are all the APIs connected?

**They do not call each other.** Each is independent. What they share:
- the same middleware (session, security checks, rate limit)
- the same database
- one notification, `onCommit(auctionId)`: after a change is saved, the real-time layer pushes fresh data

They are connected by a **workflow**: sign up, create auction, create invites, accept invite, publish, approve, accept rules, bid, close, result.

Why independent: each one can be tested and secured on its own, and there is no chain where one failure breaks the next.

## 5. Database

### Which, and why not MongoDB

**PostgreSQL.** Reasons:
1. **Row locks.** `SELECT ... FOR UPDATE` makes bids on one auction happen one at a time.
2. **Transactions.** The bid, ranking, auction and audit record are saved together or not at all.
3. **Related data.** Users, auctions, invites and bids reference each other, with foreign keys.
4. **Rules inside the database.** Check constraints, unique keys, and triggers that stop bids being edited or deleted.

MongoDB does have transactions, so do not say it cannot do this. Say: "The data is relational and the schema is fixed. PostgreSQL gives me row locks, constraints and joins naturally. MongoDB is a better fit for flexible, document-shaped data."

MySQL could also work. SQLite allows only one writer at a time and does not suit a hosted server.

### How is bidding real time?

Careful: **the database does not push anything.** The app does.

1. Browser sends `place_bid`
2. Server locks the auction row
3. Checks the rules against the database clock
4. Saves and commits
5. Replies to the bidder
6. Reads the new state and pushes a filtered copy to each Socket.IO room

The database gives correctness and order. Socket.IO gives speed.

Two extra protections:
- **Idempotency:** each bid has a `requestId`. A retry returns the first answer and does not bid twice.
- **Sequence number:** if a browser sees a gap, it fetches the full state again.

### How many database calls?

For one accepted bid, counted from the code (including `BEGIN` and `COMMIT`):

| Step | Statements |
|---|---|
| Check the session is still valid | 1 |
| Bid transaction: begin, lock, duplicate check, read bidder, insert bid, update ranking, update auction, audit, store outcome, commit | 10 (11 if the time is extended) |
| Broadcast: begin, auction, invitations, rankings, last 20 bids, commit | 6 |
| **Total** | **about 17** |

The broadcast reads once, however many sellers are watching.

### Size and scaling

- Connection pool: **10 connections** (`src/server/db.ts`)
- Database size: **not measured**. The app is not deployed. The plan is a small managed instance (256 MB RAM, 1 GB storage).
- Tested design: there is an integration test with **100 concurrent bids** from 10 sellers. Run it yourself before you mention it.

How to scale, in order:
1. Use a bigger server and database
2. Run several app instances. This needs Redis for Socket.IO and rate limits, and sticky sessions
3. Add read replicas for reports and history
4. Partition or archive old bid and audit rows

A good detail to mention: adding the Socket.IO Redis adapter is **not enough by itself**. The change notification stays inside one process, and the broadcast skips rooms that look empty on that instance (`src/server/realtime/broadcast.ts`). That code would have to change too.

Bids on the same auction are always one at a time. Different auctions run in parallel.

## 6. Privacy and security

### Passwords
- Hashed with **argon2id** (19 MiB memory, 2 passes), never stored as text
- The library adds a random salt to each hash
- At least 12 characters; common passwords are blocked
- 5 failed logins for one email locks it for 15 minutes
- An unknown email takes the same time as a wrong password

Hashing is not encryption: it cannot be reversed.

### Data in transit
- Planned for production: HTTPS and secure WebSocket, with TLS ended by the host
- In production mode: `Secure` cookie, HTTPS origin required, HSTS header
- **On your machine it is plain HTTP.** Say this honestly.
- The app code does not itself configure TLS to the database. That depends on the connection string and the host.

### Other protections
| Risk | Protection |
|---|---|
| Stolen cookie through script | `httpOnly` cookie, Content Security Policy |
| Cross-site request forgery | `SameSite=Lax`, Origin check, JSON only |
| SQL injection | parameterised queries |
| Bad input | strict zod schemas, 32 KB body limit |
| Spam | rate limits on API, login, sign-up and bids |
| Tampering with history | insert-only tables; the app's database role cannot change them |
| Old sessions | 2 hours idle, 12 hours maximum |

### Can sellers see other sellers' ratings and data?

**There are no ratings in this app.**

An approved seller sees: their own best bid and rank, the lowest price, the gap, and the last 20 bid amounts with times. They **never** see other sellers' names, company details or IDs, or the reserve price. A seller who is not yet approved sees no prices at all.

The server builds each response field by field (`src/server/engine/snapshot.ts`), so hidden data never reaches the browser.

Personal data such as GSTIN and phone is **not encrypted inside the database**. It is protected by access rules. The buyer can see these details for sellers who joined their auction.

## 7. Telegram

**This project does not use Telegram.** There is no Telegram code and no outside data source. All data is typed in by users, or created by the demo script, and stored in PostgreSQL. Live updates come from the app's own WebSocket.

If asked: "This project has no Telegram integration." If the question is about another project of yours, answer it from that project.

## 8. Business questions

### What if I bid less than the reserve price?
That is allowed, and good for the buyer. In a reverse auction the reserve is the **highest price the buyer will accept**.

Example: ceiling 70, reserve 65.
- Lowest bid 64 at close: that seller wins
- Lowest bid exactly 65: wins
- Lowest bid 66: no winner

A bid more than 10% below the current lowest asks for confirmation, to catch typing mistakes.

### Is the reserve price needed?
No, it is **optional**. It lets the buyer avoid being forced to buy at a price that is too high, without telling sellers the target. The ceiling is public to approved sellers; the reserve is secret. A seller sees only "closed, no winner".

### Why a minimum step?
Without it, sellers could lower the price by one paisa again and again, and the auction would barely move. With a step of 0.50 and a lowest bid of 69.00, 68.80 is rejected and 68.50 is accepted.

A related rule: if the lowest price changes in the last 2 minutes, 2 minutes are added, at most 10 times. This stops last-second "sniping".

### How does a seller learn about a new auction?
The buyer copies an invite link and **sends it by hand** (email, chat and so on). The app sends no email or message. After accepting, the auction appears on the seller's home page.

### How is the invite link created?
1. Server generates 32 random bytes, written as 43 URL-safe characters
2. Stores only the **SHA-256 hash** of it
3. Returns `<app address>/invite/<token>` **once**

If the database leaks, the stored hashes cannot be used as links. SHA-256 is fine here, unlike for passwords, because the token is long and random.

### How long does the link work?
**72 hours**, and **once**. It also stops working if the buyer revokes it or the auction closes or is cancelled. All these cases give the same error, so nobody can learn why.

### How does a seller contact the buyer?
**Not through the app.** There is no chat or messaging. The seller sees the buyer's business name on the invite page, and contact happens outside the app. A future version could add an in-auction question box.

## 9. Do not claim these

- It is **not deployed**. It runs locally.
- No email, SMS, chat, ratings or Telegram
- Terms and conditions are placeholder text
- Direct invites (the "CR-4" change) are planned, not built
- Performance figures are estimates, not measurements
- `README.md` still says there is no sign-up page, but one exists. Fix it before showing the repository.

## 10. Likely follow-ups

**Two sellers bid the same price at once?** The lock puts them in order. The first is accepted. The second is rejected as equal to the lowest.

**Server restarts during an auction?** Data and end time are in the database. Browsers reconnect and reload. Overdue auctions close at startup. Bids cannot be placed while it is down.

**User changes their computer clock?** Nothing changes. The database clock decides.

**Hardest problem?** Concurrency: one row lock per auction, then every check done after the lock.

**What would you improve?** Deploy with HTTPS, send email invites, support several instances, add monitoring.

## 11. Practice

1. Run the demo with one buyer and three sellers (`README.md`, "Demo walkthrough")
2. Open the browser's developer tools, Network tab, and watch the requests and WebSocket messages
3. Read `src/server/engine/bid.ts` until you can explain it without notes
4. Explain sections 1, 2 and 5 aloud
