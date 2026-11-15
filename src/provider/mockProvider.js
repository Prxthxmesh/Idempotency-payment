// A fake payment provider (think Stripe/Razorpay) running on its own port.
// It is idempotent like the real ones, and it misbehaves on purpose:
//   - PROVIDER_FAILURE_RATE:        returns 503 BEFORE charging
//   - PROVIDER_LOST_RESPONSE_RATE:  charges the card, then hangs so the caller times out
// Source "tok_decline" is always declined.
const crypto = require('node:crypto');
const express = require('express');
const config = require('../config');

const app = express();
app.use(express.json());

const responsesByKey = new Map(); // Idempotency-Key -> { paramsHash, status, body }
const charges = []; // every charge actually made ("money moved")

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hash = (obj) => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

app.post('/v1/charges', async (req, res) => {
  const key = req.get('Idempotency-Key');
  if (!key) return res.status(400).json({ error: { code: 'missing_idempotency_key', message: 'Idempotency-Key required' } });

  const { amount, currency, source, metadata = {} } = req.body;
  const paramsHash = hash({ amount, currency, source, metadata });

  await sleep(20 + Math.random() * 100); // network + processing latency

  // Idempotency: same key => same stored response, no new charge.
  const saved = responsesByKey.get(key);
  if (saved) {
    if (saved.paramsHash !== paramsHash) {
      return res.status(400).json({ error: { code: 'idempotency_mismatch', message: 'Key reused with different params' } });
    }
    res.set('Idempotent-Replayed', 'true');
    return res.status(saved.status).json(saved.body);
  }

  // Chaos 1: fail before doing anything (nothing stored, safe to retry).
  if (Math.random() < config.provider.failureRate) {
    return res.status(503).json({ error: { code: 'service_unavailable', message: 'Try again' } });
  }

  if (source === 'tok_decline') {
    const body = { error: { code: 'card_declined', message: 'Your card was declined.' } };
    responsesByKey.set(key, { paramsHash, status: 402, body });
    return res.status(402).json(body);
  }

  // Money moves here.
  const charge = {
    id: `ch_${crypto.randomBytes(8).toString('hex')}`,
    amount,
    currency,
    source,
    metadata,
    idempotencyKey: key,
    status: 'succeeded',
    createdAt: new Date().toISOString(),
  };
  charges.push(charge);
  responsesByKey.set(key, { paramsHash, status: 200, body: charge });

  // Chaos 2: the charge happened but the response never arrives in time.
  if (Math.random() < config.provider.lostResponseRate) {
    await sleep(config.provider.timeoutMs + 3000);
  }
  return res.status(200).json(charge);
});

// For verification: how many times was money actually moved?
app.get('/v1/charges', (req, res) => {
  res.json({ count: charges.length, charges });
});

app.listen(config.provider.port, () => {
  console.log(
    `Mock provider on :${config.provider.port} (failureRate=${config.provider.failureRate}, lostResponseRate=${config.provider.lostResponseRate})`,
  );
});