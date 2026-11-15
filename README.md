# Idempotent Payments API

A payment API that never charges twice, even with double clicks, simultaneous duplicate requests, lost provider responses and server crashes.

**Stack:** Node.js, Express, PostgreSQL

## How it works
1. **API layer:** `Idempotency-Key` header + UNIQUE constraint + saved response replay
2. **Provider layer:** a stable idempotency key (`payment.id`) on every provider call
3. **Business layer:** partial unique index, one active payment per order

Plus: request fingerprinting (422), fenced locks (409), resumable save points, reconcile + cleanup jobs.

## Run it
```bash
docker run --name pay-db -e POSTGRES_USER=app -e POSTGRES_PASSWORD=app -e POSTGRES_DB=payments -p 5432:5432 -d postgres:16
cp .env.example .env
npm install
npm run migrate
npm run provider      # terminal 1
npm start             # terminal 2
npm run test:dupes    # terminal 3
```

`naive.js` is the broken version, kept on purpose to show the double-charge bug.