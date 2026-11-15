// Express app: middleware, routes and the central error handler.
const express = require('express');
const { HttpError } = require('./errors');
const paymentsRouter = require('./routes/payments');

const app = express();
app.use(express.json({ limit: '10kb' }));

app.get('/health', (req, res) => res.json({ ok: true }));
app.use('/', paymentsRouter);

// Central error handler: known errors -> their HTTP status; anything else -> 500.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof HttpError) {
    res.set(err.headers);
    return res.status(err.status).json(err.toBody());
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'invalid_json', message: 'Body must be valid JSON.' } });
  }
  console.error('Unhandled error', err);
  // 500 is retryable by the client with the SAME key: the lock was released and the
  // saved recovery_point lets the retry resume safely.
  return res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong. Retry with the same Idempotency-Key.' } });
});

module.exports = app;