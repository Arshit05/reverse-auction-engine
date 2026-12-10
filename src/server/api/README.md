# API reference

35 HTTP endpoints under `/api`, 1 health check and 5 live (Socket.IO) events.

## Where the code is

```
src/server/api/
  index.ts      registers all routers and the shared security checks
  http.ts       input parsing and error replies used by the routes
  routes/       the endpoints, one file per topic; each one is marked "// API: METHOD /path"
```

The auction logic behind the routes is in `src/server/engine/`. Live events are in `src/server/realtime/`.
In the browser, every call goes through one helper, `src/web/api.ts`.

## Calling the API

- Local address: `http://localhost:3000` (the web app on port 5173 forwards `/api` to it).
- Log in first. The server sets a `sid` session cookie, and later requests send it back.
- Every `POST`, `PUT` and `PATCH` needs both headers below, even with an empty body `{}`, or it returns `403`. This is the CSRF protection.

  ```
  Origin: http://localhost:5173
  Content-Type: application/json
  ```

- Money is sent as a rupee string (`"70.00"`) and returned as whole paise (`7000`). Times are ISO 8601 in UTC.
- `GET` reads, `POST` creates or performs an action, `PUT` replaces, `PATCH` changes part of something.

## All endpoints

"Used by" paths are relative to `src/web/`.

| Method | Path (after `/api`) | Who | What it does | Route file | Used by |
|---|---|---|---|---|---|
| POST | `/signup` | anyone | Create a buyer or seller account | signup | pages/setup/signup.tsx |
| POST | `/login` | anyone | Start a session | auth | pages/setup/auth.tsx, onboarding.tsx |
| POST | `/logout` | anyone | End the session | auth | components/Shell.tsx |
| GET | `/me` | logged in | Who am I | auth | pages/setup/ui.tsx and others |
| PATCH | `/account` | buyer | Set the business name | listed | pages/setup/listed.tsx |
| GET | `/auctions` | logged in | My auctions | auctions | pages/setup/buyer.tsx, seller.tsx |
| POST | `/auctions` | buyer | Create a draft auction | auctions | pages/setup/buyer.tsx |
| PATCH | `/auctions/:id` | owner | Edit a draft | auctions | pages/setup/buyer.tsx |
| POST | `/auctions/:id/publish` | owner | Publish a draft | auctions | pages/setup/buyer.tsx |
| POST | `/auctions/:id/cancel` | owner | Cancel with a reason | cancel | pages/live/buyer.tsx |
| POST | `/auctions/:id/reschedule` | owner | New start time for a waiting auction | listed | pages/setup/listed.tsx |
| GET | `/auctions/:id/terms` | invited seller | Rules and terms text | auctions | pages/live/terms.tsx |
| POST | `/auctions/:id/accept-rules` | invited seller | Accept them before bidding | auctions | pages/live/seller.tsx |
| POST | `/auctions/:id/invites` | owner | Create an invite link | invites | pages/setup/invites.tsx |
| GET | `/auctions/:id/invites` | owner | List links and their status | invites | pages/setup/invites.tsx |
| POST | `/auctions/:id/invites/:inviteId/revoke` | owner | Cancel an unused link | invites | pages/setup/invites.tsx |
| GET | `/invites/:token` | anyone with link | What the link is for | invites | pages/setup/onboarding.tsx |
| POST | `/invites/:token/accept` | anyone with link | Join, signing up or signing in | invites | pages/setup/onboarding.tsx |
| POST | `/invites/:token/claim` | logged-in seller | Join with the current account | invites | pages/setup/onboarding.tsx |
| GET | `/profile/latest` | seller | My last company details | sellers | pages/setup/onboarding.tsx |
| PUT | `/profile/:buyerId` | seller | Correct my details for a buyer | sellers | pages/setup/onboarding.tsx |
| POST | `/auctions/:id/sellers/:sid/approve` | owner | Approve an invited seller | sellers | pages/live/buyer.tsx |
| POST | `/auctions/:id/sellers/:sid/reject` | owner | Reject with a reason | sellers | pages/live/buyer.tsx |
| GET | `/listings` | seller | Listed auctions open to requests | listed | pages/setup/seller-listed.tsx |
| POST | `/auctions/:id/join-requests` | seller | Ask to join | join-requests | pages/setup/seller-listed.tsx |
| GET | `/join-requests` | seller | My requests | join-requests | pages/setup/seller-listed.tsx |
| GET | `/auctions/:id/requests` | owner | Requests for my auction | join-requests | pages/setup/listed.tsx |
| POST | `/auctions/:id/requests/:requestId/approve` | owner | Approve a request | join-requests | pages/setup/listed.tsx |
| POST | `/auctions/:id/requests/:requestId/reject` | owner | Reject with a reason | join-requests | pages/setup/listed.tsx |
| GET | `/auctions/:id/snapshot` | owner or invited | Current auction state | snapshots | pages/live/useRoom.ts |
| GET | `/auctions/:id/result` | owner or invited | Outcome | results | pages/result/buyer.tsx, seller.tsx |
| POST | `/auctions/:id/override` | owner | Pick a different winner | results | pages/result/buyer.tsx |
| GET | `/auctions/:id/export.csv` | owner | Download the history | results | pages/result/buyer.tsx |
| GET | `/notifications` | logged in | My notifications | notifications | components/Notifications.tsx |
| POST | `/notifications/:id/read` | logged in | Mark one as read | notifications | components/Notifications.tsx |

Outside `/api`: `GET /healthz` (in `src/server/app.ts`) answers `{"status":"ok"}` when the database is reachable.

## Examples

Responses are shortened from real calls. `204` means success with no body.

### Account

```
POST /api/signup
{ "email": "buyer@example.com", "password": "<12+ characters>", "role": "buyer", "acceptNotice": true }
201 { "id": "9086...", "email": "buyer@example.com", "role": "buyer" }

POST /api/login
{ "email": "buyer@example.com", "password": "<password>" }
200 { "id": "9086...", "email": "buyer@example.com", "role": "buyer" }

POST /api/logout          {}   -> 204

GET /api/me
200 { "id": "9086...", "email": "buyer@example.com", "role": "buyer", "displayName": "Demo Metals Pvt Ltd" }

PATCH /api/account
{ "displayName": "Demo Metals Pvt Ltd" }   -> 204
```

### Auctions

```
POST /api/auctions
{ "product": "Steel rods 12mm", "qty": 500, "unit": "kg", "deliveryTerms": "Delivered to Pune",
  "ceiling": "70.00", "reserve": "65.00", "step": "0.50",
  "startAt": "<a future time, e.g. 2027-01-15T10:00:00+05:30>", "durationMin": 10,
  "visibility": "private" }
201 { "id": "11e4..." }
(reserve may be null; visibility is "private" or "listed")

GET /api/auctions
200 { "view": "buyer", "auctions": [ { "id": "11e4...", "product": "Steel rods 12mm", "state": "scheduled",
      "invitedCount": 3, "approvedCount": 3, "pendingCount": 0, ... } ] }
(a seller gets "view": "seller" with approvalStatus instead of the counts)

PATCH /api/auctions/:id               { "startAt": "<future time>" }   -> 204   (draft only)
POST  /api/auctions/:id/publish       {}                               -> 204   (private: needs 3 invited)
POST  /api/auctions/:id/cancel        { "reason": "Requirement postponed" }
200 { "state": "cancelled" }
POST  /api/auctions/:id/reschedule    { "startAt": "<over 15 minutes ahead>" }  -> 204

GET /api/auctions/:id/terms
200 { "version": "v0-placeholder", "notice": "PLACEHOLDER, NOT LEGAL ADVICE", "rules": [ ... ], ... }

POST /api/auctions/:id/accept-rules   { "tcVersion": "v0-placeholder" }   -> 204
```

### Invite links

```
POST /api/auctions/:id/invites        { "label": "Alpha Wires" }
201 { "id": "844d...", "label": "Alpha Wires", "url": "http://localhost:5173/invite/<token>", "expiresAt": "..." }
(the link is shown only this once)

GET /api/auctions/:id/invites
200 { "invites": [ { "id": "c5fb...", "label": "Alpha Wires", "status": "unused", "expiresAt": "...", ... } ] }

POST /api/auctions/:id/invites/:inviteId/revoke   {}   -> 204

GET /api/invites/:token
200 { "buyerName": "Demo Metals Pvt Ltd", "product": "Steel rods 12mm", "qty": 500, "unit": "kg", "startAt": "...", ... }

POST /api/invites/:token/accept
{ "email": "seller1@example.com", "password": "<12+ characters>", "consent": true,
  "profile": { "companyName": "Alpha Wires", "gstin": "27ABCDE1234F1Z5",
               "contactName": "Asha", "contactPhone": "9876500001" } }
200 { "id": "6170...", "email": "seller1@example.com", "role": "seller" }

POST /api/invites/:token/claim        { "profile": { ...as above }, "consent": true }
200 { "id": "125e...", "email": "seller3@example.com", "role": "seller" }
```

### Seller verification

```
GET /api/profile/latest
200 { "profile": { "companyName": "...", "gstin": "...", "contactName": "...", "contactPhone": "..." } }

PUT  /api/profile/:buyerId                     { ...the four profile fields }   -> 204
POST /api/auctions/:id/sellers/:sid/approve    {}                               -> 204
POST /api/auctions/:id/sellers/:sid/reject     { "reason": "GSTIN does not match company" }   -> 204
```

### Listed auctions and join requests

```
GET /api/listings
200 { "listings": [ { "auctionId": "b29b...", "buyerName": "Demo Metals Pvt Ltd", "product": "Steel rods 12mm",
      "requestsCloseAt": "...", "myStatus": "none", ... } ] }

POST /api/auctions/:id/join-requests           { "profile": { ... }, "consent": true }
201 { "status": "requested" }

GET /api/join-requests
200 { "requests": [ { "auctionId": "b29b...", "status": "requested", "auctionStatus": "open", ... } ] }

GET /api/auctions/:id/requests
200 { "requests": [ { "id": "bf2b...", "status": "requested", "profile": { ... }, ... } ] }

POST /api/auctions/:id/requests/:requestId/approve   {}                                       -> 204
POST /api/auctions/:id/requests/:requestId/reject    { "reason": "Outside delivery area" }    -> 204
```

### Live state, result and history

```
GET /api/auctions/:id/snapshot
200 (buyer)  { "view": "buyer", "state": "live", "seq": 16, "l1Paise": 6300, "reservePaise": 6500, "endAt": "...", ... }
200 (seller) { "view": "seller", "state": "live", "seq": 16, "approvalStatus": "approved", ... }
(the seller's response never contains the reserve or other sellers' identities)

GET /api/auctions/:id/result
200 (buyer)  { "auction": { "state": "awarded", ... },
               "award": { "companyName": "Supplier 1 Pvt Ltd", "amountPaise": 6300, "kind": "auto", ... }, ... }
200 (seller) { "auction": { ... }, "outcome": "won", "rank": 1, "bidPlaced": true, ... }

POST /api/auctions/:id/override      { "sellerId": "<uuid>", "reason": "Faster delivery agreed" }
200 (the buyer result, now with "kind": "override")

GET /api/auctions/:id/export.csv
200 text/csv: "event_id","time_utc","event","seller_company","seller_gstin","amount_inr",...
```

### Notifications

```
GET /api/notifications?limit=2
200 { "items": [ { "id": "5ab8...", "type": "join_request_received", "params": { "product": "Steel rods 12mm" },
      "read": false, ... } ], "unreadCount": 2 }

POST /api/notifications/:id/read     {}   -> 204
```

## Live events (Socket.IO)

Bidding does **not** use HTTP. It goes over a WebSocket that uses the same session cookie.

| Event | Direction | Used for |
|---|---|---|
| `join_auction` | browser to server | Enter an auction room |
| `place_bid` | browser to server | Place a bid; the reply says accepted or rejected |
| `auction:update` | server to browser | New state after any change |
| `notification:new` | server to browser | A new notification |
| `notification:read` | server to browser | A notification was read in another tab |

```
join_auction  { "auctionId": "<uuid>" }
reply         { "ok": true, "update": { "seq": 14, "serverTime": "...", "snapshot": { ... } } }

place_bid     { "auctionId": "<uuid>", "amount": "69.00", "requestId": "<new uuid v4>", "confirmedUnusual": false }
accepted      { "accepted": true, "seq": 14, "serverTime": "...", "amountPaise": 6900 }
rejected      { "accepted": false, "reason": "equals_l1", "serverTime": "...", "nextValidPaise": 6850 }
```

## Errors

Errors look like `{ "error": "<code>", "fields": { ... } }`.

| Status | Meaning |
|---|---|
| 400 | Invalid input; `fields` says which |
| 401 | Not logged in, or wrong password |
| 403 | Not allowed, or missing `Origin` / JSON header |
| 404 | Not found (also used so that private things are not revealed) |
| 409 | Conflicts with the current state, for example publishing twice |
| 429 | Too many requests |
