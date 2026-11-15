# Idempotent Payments API

A payment API that **charges a customer exactly once**, even with double clicks, simultaneous duplicate requests, provider timeouts, lost responses and a server killed in the middle of a payment.

**Stack:** Node.js · Express · PostgreSQL · Docker
**Tested with:** an end-to-end chaos test. Twenty identical requests arrive at once, then 75 concurrent clients pay against a provider that fails 20–40% of the time and *loses responses after charging*. Every order is charged exactly once.

---

## The problem

The same payment request can reach a server more than once: the user double-clicks, the mobile app retries after a timeout, a load balancer retries, or the server crashes halfway and the client tries again.

The most dangerous case is the **lost response**. The provider charges the card, but its reply never arrives, so the server times out without knowing whether money moved. Retry blindly and you may charge twice. Never retry and you may lose a real payment.

`naive.js` in this repo is a deliberately broken version that shows both bugs.

---

## The design: three layers of protection

| Layer | Mechanism | Stops |
| --- | --- | --- |
| **1. Client → API** | `Idempotency-Key` header, a `UNIQUE (user_id, idempotency_key)` constraint in Postgres, and the final response saved for replay | Double clicks, client retries, retry storms |
| **2. API → Provider** | Every provider call uses a **stable** idempotency key (`payments.id`), created before any money moves | Double charges when *we* retry after a timeout or a crash |
| **3. Business rule** | Partial unique index: one `pending` or `succeeded` payment per order | Buggy clients sending a *new* key for the same order |

### What happens to each request

```mermaid
flowchart TD
    A[Request with Idempotency-Key] --> B["Claim: INSERT ... ON CONFLICT DO NOTHING"]
    B --> C{Row inserted?}
    C -- yes --> P1[["Proceed: this request owns the key"]]
    C -- no --> D["Lock existing row (SELECT ... FOR UPDATE)"]
    D --> E{Same request fingerprint?}
    E -- no --> R422["422 idempotency_key_reused"]
    E -- yes --> F{Already finished?}
    F -- yes --> RR["Replay saved response<br/>Idempotent-Replayed: true"]
    F -- no --> G{"Locked in the last 30 s?"}
    G -- yes --> R409["409 request_in_progress<br/>Retry-After: 1"]
    G -- "no (crashed or failed earlier)" --> H[Take over with a new lock_token]
    H --> P2[["Proceed: resume from recovery_point"]]
```

### The payment runs as resumable save points

```mermaid
flowchart LR
    S([started]) -- "tx: insert payment 'pending'" --> PC([payment_created])
    PC -- "call provider with key = payments.id<br/>tx: update payment + save response" --> F([finished])
    PC -. "timeout / 5xx: 503,<br/>lock released" .-> R[client retry or<br/>reconcile job]
    R -. "resumes here" .-> PC
```

Each arrow is atomic. If the process dies between two arrows, the next retry (or the reconcile job) reads `recovery_point` and **continues from there** instead of starting over.

---

## Key techniques

- **Atomic claim.** `INSERT ... ON CONFLICT DO NOTHING RETURNING *` returns one row to exactly one of N simultaneous requests. Postgres makes the others wait, then do nothing. No check-then-act race.
- **Request fingerprint.** SHA-256 of the method, path and canonical JSON body (with sorted keys). If a key is reused with a different body, the API returns 422 instead of silently replaying another request's answer.
- **Lock with timeout.** Concurrent duplicates get `409 Retry-After: 1`. A lock older than 30 s is considered abandoned, so a retry can take over from a crashed server. The age is checked with the database clock (`now()`), so there is no clock skew between servers.
- **Fencing token.** Every write includes `WHERE lock_token = $mine`. A paused "zombie" request whose lock was taken over updates 0 rows and backs off, instead of overwriting the new owner's result.
- **Saved responses.** Final answers are stored as JSONB and replayed byte-for-byte, *including failures* such as `402 card_declined` and `409 order_already_paid`.
- **Transient vs final errors.** Timeouts, 5xx and 429 mean the outcome is unknown, so the client gets 503 and the payment stays resumable. A decline is final, so it is saved and replayed.
- **Safe provider retries.** Up to 3 attempts, with exponential backoff and full jitter, always with the **same** provider key.
- **No network calls inside transactions.** The provider call happens between two short transactions, so database locks are never held while waiting on the network.
- **Money as integers.** Amounts are stored in minor units (`49900` paise = ₹499), never as floats.

---

## API

`POST /payments`

| Header | Required | Notes |
| --- | --- | --- |
| `Idempotency-Key` | yes | 16–255 chars `[A-Za-z0-9_-]`. Use a UUID v4, created **once per user action**. |
| `X-User-Id` | yes | Stand-in for real auth (JWT). Keys are scoped per user. |

```json
{ "amount": 49900, "currency": "INR", "orderId": "order-101", "source": "tok_visa" }
```

| Situation | Response |
| --- | --- |
| First request | `201` + payment |
| Same key, same body, after it finished | Same status and body, header `Idempotent-Replayed: true` |
| Same key, still processing | `409 request_in_progress`, `Retry-After: 1` |
| Same key, different body | `422 idempotency_key_reused` |
| New key, order already paid or pending | `409 order_already_paid` (saved and replayed) |
| Card declined | `402 card_declined` (saved and replayed) |
| Provider down or timing out | `503 provider_unavailable`, `Retry-After: 2` (retry with the **same** key) |
| Missing or invalid key, invalid body | `400` (the key is not consumed) |

Also available: `GET /payments?orderId=...` and `GET /payments/:id`.

---

## Project structure

```
db/001_init.sql                 tables, unique constraint, partial unique index
scripts/migrate.js              applies db/*.sql once, tracked in schema_migrations
scripts/test-duplicates.js      end-to-end duplicate + chaos test
src/config.js                   settings from environment variables
src/db.js                       connection pool + withTransaction helper
src/errors.js                   error types that encode retry semantics
src/idempotency.js              claim, fingerprint, fenced updates, replay   ← the core
src/services/paymentService.js  resumable payment state machine
src/provider/providerClient.js  provider calls: timeout, retry, backoff + jitter
src/provider/mockProvider.js    fake Stripe/Razorpay that fails and loses responses on purpose
src/routes/payments.js          HTTP endpoints
src/app.js, src/server.js       Express app, central error handler, graceful shutdown
src/jobs/reconcile.js           finishes payments stuck mid-way (run every minute)
src/jobs/cleanup.js             deletes expired keys in batches (run hourly)
naive.js                        the broken version, kept to demonstrate the bug
```

---

## Run it locally

Requires Node.js 20.6+ and Docker.

```bash
docker run --name pay-db -e POSTGRES_USER=app -e POSTGRES_PASSWORD=app -e POSTGRES_DB=payments -p 5432:5432 -d postgres:16
cp .env.example .env
npm install
npm run migrate
```

Then, in three terminals:

```bash
npm run provider      # mock provider on :4000 (chaos rates from .env)
npm start             # API on :3000
npm run test:dupes    # the end-to-end test
```

> If port 5432 is already used on your machine (for example by a locally installed PostgreSQL), map the container to another port (`-p 5433:5432`) and update `DATABASE_URL` in `.env`.

### Try it by hand

```bash
pay() { curl -i -s -X POST localhost:3000/payments -H 'Content-Type: application/json' -H 'X-User-Id: priya' -H "Idempotency-Key: $1" -d "$2"; echo; }

pay key-order-101-click-1 '{"amount":49900,"currency":"INR","orderId":"order-101","source":"tok_visa"}'   # 201
pay key-order-101-click-1 '{"amount":49900,"currency":"INR","orderId":"order-101","source":"tok_visa"}'   # 201, replayed
pay key-order-101-click-1 '{"amount":99900,"currency":"INR","orderId":"order-101","source":"tok_visa"}'   # 422
pay key-order-101-click-2 '{"amount":49900,"currency":"INR","orderId":"order-101","source":"tok_visa"}'   # 409 order_already_paid
```

---

## Testing

`npm run test:dupes` checks the **provider's ledger**, the ground truth for "how many times did money move", not just the HTTP responses:

- 20 identical requests at the same instant → exactly 1 payment row, 1 charge (typically `{ 201: 1, 409: 19 }`)
- Retry after success → same status, byte-identical body, `Idempotent-Replayed: true`
- Same key + different amount → 422. A new key for a paid order → 409.
- Declines are saved and replayed, and a new card afterwards succeeds
- **Chaos:** 25 orders × 3 concurrent clients, with the provider failing and losing responses → every order charged exactly once

**Proving the test catches bugs.** If the provider client sends a fresh random key on every attempt (the naive approach), the chaos test reports several double-charged orders. With the stable `payments.id` key it passes every run, including at 40% failure / 40% lost-response rates.

**Crash recovery, verified by hand.** Kill the API with `kill -9` in the middle of a payment, after the provider has charged. The key is left at `payment_created`, locked, and the payment is `pending`. An immediate retry gets `409`. After the 30 s lock timeout, the retry takes over, calls the provider with the same `payments.id`, receives the *existing* charge, and returns `201`. The order is still charged once. If the client never retries, `npm run reconcile` finishes it.

---

## Design decisions and trade-offs

**Why Postgres and not Redis for the keys?** Redis `SET NX` can claim a key, but the payment row lives in Postgres. Keeping the key in the same database lets one transaction update the payment and its saved response together, so they can never disagree. With Redis there is a window between the two writes that needs extra handling.

**Why create the payment row before calling the provider?** It gives a stable provider key (`payments.id`) that survives retries and crashes. Without it, a resumed request would have no way to send the same key again.

**Why save failures like 402 and 409?** Retries must get the same answer. A card that was declined must not be charged on retry, and a client must see a consistent result.

**Why is 503 not saved?** It is temporary. The key stays at `payment_created`, so the next retry finishes the payment instead of replaying an error forever.

**Why a 30-second lock timeout?** It must be longer than the slowest legitimate request (provider timeout × attempts + backoff ≈ 7 s), or a healthy request could be taken over. The fencing token protects correctness if that ever happens anyway.

**What happens after a key expires (24 h)?** Cleanup deletes it, but the per-order partial unique index still blocks a second active payment for the same order.

**Scaling.** The API is stateless, since all coordination lives in Postgres, so it can scale horizontally. The jobs use `FOR UPDATE SKIP LOCKED`, so several copies can run in parallel without processing the same row twice.

---

## Running it in production (AWS)

| Concern | Here | In production |
| --- | --- | --- |
| Database | Docker Postgres | RDS / Aurora PostgreSQL (Multi-AZ) |
| API | `npm start` | ECS Fargate behind an ALB |
| Jobs | `npm run reconcile` / `cleanup` | EventBridge Scheduler (every 1 min / 1 hour) |
| Secrets | `.env` | Secrets Manager |
| Monitoring | console logs | CloudWatch alarms: payments `pending` > 5 min, 409/503 rates, reconcile failures |
| Auth | `X-User-Id` header | JWT / Cognito |

**Alternative store:** DynamoDB. `PutItem` with `attribute_not_exists` is the claim, a TTL attribute handles cleanup, a `ConditionExpression` on `lock_token` is the fence, and `TransactWriteItems` updates the key and the payment together.

**Next steps:** handle provider webhooks idempotently (`UNIQUE(event_id)`), add metrics, and add a periodic job that reconciles against the provider's own records.