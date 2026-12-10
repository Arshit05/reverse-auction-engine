# Reverse Auction Engine

In the app the product is called **Dippr** ("the lowest bid wins"); "Reverse Auction Engine" remains the working name of this repository.

A web app where a buyer invites suppliers to a live, timed, reverse auction: the price only goes down, and the lowest valid bid at the close wins. Buyers see who bids what. Suppliers see only their own bids, their rank and the lowest price, never other suppliers' identities. Money is handled in whole paise, and every bid and award is recorded in an insert-only audit trail.

**This is a demonstration build that runs on your own computer. It is not deployed anywhere.**

## Project structure

```
src/
  server/            Node.js backend
    api/             HTTP endpoints (routes/); full list with examples in api/README.md
    auth/            passwords, sessions, permissions, rate limits
    engine/          auction logic: bid, close, cancel, override, snapshot, result, export
    realtime/        Socket.IO live updates
    queries.ts       SQL shared by the routes and the engine
    sweeper.ts       timer that starts and closes auctions
    app.ts, index.ts Express app and server start
  web/               React frontend (pages/, components/)
  shared/            types, validation, money and auction rules used by both sides
migrations/          database tables, applied in order
scripts/             setup, migration and demo data
tests/               unit and integration tests
```

API reference: [src/server/api/README.md](src/server/api/README.md)

## Run it on your own computer

1. Install [Git](https://git-scm.com/downloads), [Node.js 24](https://nodejs.org/) and [PostgreSQL 17](https://www.postgresql.org/download/).
2. Get the code:
   ```
   git clone https://github.com/Arshit05/reverse-auction-engine.git
   cd reverse-auction-engine
   ```
3. Do the one-time setup: [Windows](#one-time-setup-windows) or [macOS and Linux](#one-time-setup-macos-and-linux).
4. Start the app with `npm run dev` and open http://localhost:5173.
5. Optional: follow the [demo walkthrough](#demo-walkthrough) to create sample data and run an auction.

## Prerequisites

- Windows 10 or 11, macOS, or Linux
- Node.js 24 (LTS). Check with `node -v`.
- PostgreSQL 17, listening on `localhost:5432`, with a superuser (usually `postgres`) whose password you know.
- Two browsers or browser profiles per supplier you want to test (see the walkthrough).

## One-time setup (Windows)

Open PowerShell in the repository folder. If `psql` is not on your PATH, add your PostgreSQL `bin` folder first (for example `$env:Path = "C:\Program Files\PostgreSQL\17\bin;$env:Path"`).

```powershell
# 1. Generate random passwords (random hex is safe inside database URLs).
$owner  = node -p "require('crypto').randomBytes(24).toString('hex')"
$app    = node -p "require('crypto').randomBytes(24).toString('hex')"
$secret = node -p "require('crypto').randomBytes(32).toString('hex')"

# 2. Create the databases, then the two roles. You are asked for the postgres password.
psql -U postgres -h localhost -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE auction_dev" -c "CREATE DATABASE auction_test"
psql -U postgres -h localhost -d postgres -v ON_ERROR_STOP=1 -v owner_password=$owner -v app_password=$app -f scripts/setup-roles.sql

# 3. Create .env (git-ignored) from .env.example with the generated values.
Copy-Item .env.example .env
@(
  "DATABASE_URL=postgres://auction_app:$app@localhost:5432/auction_dev",
  "MIGRATION_DATABASE_URL=postgres://auction_owner:$owner@localhost:5432/auction_dev",
  "TEST_DATABASE_URL=postgres://auction_app:$app@localhost:5432/auction_test",
  "TEST_MIGRATION_DATABASE_URL=postgres://auction_owner:$owner@localhost:5432/auction_test",
  "SESSION_SECRET=$secret",
  "APP_ORIGIN=http://localhost:5173",
  "PORT=3000",
  "NODE_ENV=development"
) | Set-Content -Path .env -Encoding ascii

# 4. Install exactly the locked dependencies, then create the tables (runs as the owner role).
npm ci
npm run migrate
```

Optional, local development only: all local traffic comes from 127.0.0.1, so the per-IP sign-up limit (5 per hour, 20 per day) can block repeated invite accepts. Add `DEV_SIGNUP_LIMIT_MULTIPLIER=20` (integer 1 to 1000) to `.env` to multiply those per-IP limits. It is ignored when `NODE_ENV=production`; the global limit is unchanged.

`auction_owner` owns the database objects and is used only by `npm run migrate`. `auction_app` is what the server runs as, and it cannot change or delete the audit tables. The passwords exist only in `.env`.

## One-time setup (macOS and Linux)

Run these in a terminal in the repository folder. PostgreSQL must be running. The `psql` commands ask for the `postgres` user's password; if your installation has none, set one first.

```bash
# 1. Generate random passwords.
owner=$(openssl rand -hex 24)
app=$(openssl rand -hex 24)
secret=$(openssl rand -hex 32)

# 2. Create the databases, then the two roles.
psql -U postgres -h localhost -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE auction_dev" -c "CREATE DATABASE auction_test"
psql -U postgres -h localhost -d postgres -v ON_ERROR_STOP=1 -v owner_password="$owner" -v app_password="$app" -f scripts/setup-roles.sql

# 3. Create .env (git-ignored).
cat > .env <<EOF
DATABASE_URL=postgres://auction_app:$app@localhost:5432/auction_dev
MIGRATION_DATABASE_URL=postgres://auction_owner:$owner@localhost:5432/auction_dev
TEST_DATABASE_URL=postgres://auction_app:$app@localhost:5432/auction_test
TEST_MIGRATION_DATABASE_URL=postgres://auction_owner:$owner@localhost:5432/auction_test
SESSION_SECRET=$secret
APP_ORIGIN=http://localhost:5173
PORT=3000
NODE_ENV=development
EOF

# 4. Install dependencies and create the tables.
npm ci
npm run migrate
```

## After setup

To use your own buyer instead of the demo data, create one (you are asked for the password twice; 12 or more characters):

```powershell
npm run seed:buyer -- --email you@example.com --display-name "Your Business Name"
```

The display name is shown to suppliers on invite pages. Buyers and sellers can also sign up in the app.

### If PostgreSQL is stopped

If you see connection errors (`ECONNREFUSED`), start PostgreSQL: on Windows from the Services app (or `pg_ctl start -D <data folder>`), on macOS with `brew services start postgresql@17` for a Homebrew install, on Linux with `sudo systemctl start postgresql`.

## Running it

**Development (use this for the demo).** Starts the API on port 3000 and the web app on port 5173:

```powershell
npm run dev
```

Open http://localhost:5173 (not port 3000).

**Production build.**

```powershell
npm run build
npm start
```

`npm start` runs the built server and serves the built web app. It reads real environment variables (it does not read `.env`) and, by design, requires `NODE_ENV=production` plus an **https** `APP_ORIGIN` for the web app to be served and for secure cookies. A plain `http://localhost` setup therefore cannot run in production mode, so the local demo uses `npm run dev`. Production start is meant for a future HTTPS deployment.

## Demo walkthrough

Needs `.env` and the migration done, and the dev server running (`npm run dev`) in one terminal.

1. **Create the demo data.** In a second terminal:
   ```powershell
   npm run demo:seed
   ```
   It prints, once, a buyer login (`demo-buyer@example.com` and a random password), the start time of a draft auction (**Steel rods 12mm, 500 kg, ceiling Rs 70.00 per kg, step Rs 0.50, 10 minutes**) and three single-use invite links. Copy them somewhere temporary. The password is not stored; if you lose it, run `npm run reset-password -- --email demo-buyer@example.com`. The start time is 60 minutes ahead by default; use `npm run demo:seed -- --start-in 15` to start sooner (5 to 1440 minutes). A second run needs a new buyer: `npm run demo:seed -- --email demo2@example.com`. The script refuses to run when `NODE_ENV` is `production` or the database is not on this computer.
2. **Log in as the buyer** at http://localhost:5173/login. You land on "My auctions" (`/buyer`) and see the draft with 3 invited, 0 approved.
3. **Invite links.** The three links are already created. You can create more or revoke unused ones from the auction card.
4. **Onboard three suppliers.** Open each link in a separate browser profile (or private window) so the sessions do not mix: `/invite/<token>`. The page shows the buyer name and the auction. Each supplier enters an email, a password of 12 or more characters and company details (company name, GSTIN such as `27ABCDE1234F1Z5`, contact name, phone such as `9876543210`). Each is then waiting for approval at `/seller`.
5. **Publish** from the buyer's auction card (the draft must still be in the future). The auction becomes "Scheduled". Publishing needs at least 3 invited suppliers.
6. **Approve** each supplier on the buyer's auction page (click the auction title, `/buyer/auctions/<id>/live`). Only approved suppliers can bid. Publishing with fewer than 3 approved asks you to confirm.
7. **Suppliers accept the rules.** Each supplier opens the auction from `/seller`, reads the rules and terms and ticks accept. This is needed once, before the first bid.
8. **Bid.** When the start time passes the auction goes Live. Suppliers place bids, each at most Rs 70.00 and below their own last bid by at least Rs 0.50. For example A bids 69.50, B 69.00, C 68.50. To take the lead you must beat the lowest price by at least Rs 0.50; an equal bid is rejected. A bid more than 10% below the lowest (below about 61.65 here) asks for a second confirmation. Suppliers see only their own rank and the lowest price; the buyer sees all bidders.
9. **Extension.** Change the lowest price during the last 2 minutes and the end moves out by 2 minutes (at most 10 times). The countdown on every screen updates.
10. **Close.** At the end time the lowest valid bid wins automatically and the auction shows as closed. Open the result page from the auction title (`/buyer/auctions/<id>/result`, `/seller/auctions/<id>/result`; reload if the room has not switched over). The buyer sees the award; each supplier sees only whether they won.
11. **Override.** For 24 hours after close, the buyer may pick a different bidder once, with a written reason of at least 10 characters, after a confirmation. The result page shows the original award and the change.
12. **CSV.** The buyer's result page has "Download bid and award history (CSV)" (`/api/auctions/<id>/export.csv`). It lists every bid and award.

**Listed auction (sellers ask to join).** `npm run demo:cycle -- --listed --start-in 25` creates a draft listed auction with nobody invited. A listed auction must start more than 15 minutes ahead, and join requests close 15 minutes before the start, so 25 leaves 10 minutes to publish and request. At least 2 approved sellers are needed, or it waits for a new start time.

## The rules, in plain language

- The price goes down. No bid may be above the ceiling price. Prices are per unit, delivered, excluding tax.
- Each new bid must be below your own last bid by at least the minimum step.
- To take the lowest price you must beat it by at least the minimum step. Equal prices rank by which the server received first.
- A change of lowest price in the last 2 minutes adds 2 minutes, at most 10 times. Server time alone decides.
- A bid more than 10% below the lowest price needs a second confirmation.
- Bids cannot be withdrawn, and each accepted bid is a binding offer.
- The buyer may set a confidential reserve price. If the best bid is above it, there is no winner.
- The buyer may cancel before the end with a written reason that invited sellers can see.
- At close the lowest valid bid wins automatically, subject to the reserve. The award is conditional for 24 hours (see Override).

## Security model, briefly

- Anyone can sign up as a buyer or seller (rate limited). A seller joins an auction by a single-use invite link (72 hours), or by asking to join a listed auction, and must be approved by the buyer.
- Passwords are hashed with Argon2id. Invite tokens are stored only as hashes. Sessions are server-side cookies.
- The server runs as a database role that owns nothing and cannot alter, delete or truncate bids, awards or the audit log.
- All amounts are integer paise; the server clock decides every timing question.
- Suppliers never receive other suppliers' identities or the buyer's reserve price.

## Known limits

- **Single instance.** One server process on one computer; no clustering or failover.
- **Do not restart the server during a live auction.** Restarting is only safe when nothing is running or scheduled to start.
- **The terms and conditions are a placeholder** (version `v0-placeholder`). They need legal review and **must not be used for real commercial trading**.
- **Not deployed.** There is no hosting, HTTPS or email; invite links are copied by hand.
- **Retention is 3 years.** Bids and audit events are insert-only, with no deletion tooling. Any purge would be an operator-run, logged archive that anonymises emails (not built).
- **D-2 (Low, by design):** five failed logins for an email lock that email for 15 minutes, so someone who knows an address can lock it out for a while.
- **D-3 (Low, by design):** accepting an invite with an email that already has an account fails with an invalid-credentials error, which reveals that the account exists to a holder of a valid invite link.
- Draft auctions cannot be edited in the interface; to change a draft's start time, run `demo:seed` again with another email.

## Tests

The full suite needs the databases above and `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` in `.env`; tests that need them are skipped without.

```powershell
npm run typecheck
npm run lint
npm test
```

Tests create and drop their own throwaway schemas inside `auction_test`. Do not run two test runs at the same time.
