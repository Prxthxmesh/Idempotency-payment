// HTTP routes for payments.
const express = require('express');
const { pool } = require('../db');
const { HttpError } = require('../errors');
const { readIdempotencyKey, hashRequest, acquireKey } = require('../idempotency');
const { runPayment, toApi } = require('../services/paymentService');

const router = express.Router();

// Express 4 does not catch rejected promises; this forwards them to the error handler.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Stand-in for real auth (JWT, session...). Idempotency keys are scoped per user. */
function requireUser(req) {
  const userId = req.get('X-User-Id');
  if (!userId) throw new HttpError(401, 'unauthenticated', 'X-User-Id header is required.');
  return userId;
}

function validatePaymentBody(body) {
  const { amount, currency, orderId, source } = body || {};
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new HttpError(400, 'invalid_amount', 'amount must be a positive integer in minor units (e.g. paise).');
  }
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new HttpError(400, 'invalid_currency', 'currency must be a 3-letter ISO code like "INR".');
  }
  if (typeof orderId !== 'string' || orderId.length === 0 || orderId.length > 100) {
    throw new HttpError(400, 'invalid_order_id', 'orderId is required (max 100 chars).');
  }
  if (typeof source !== 'string' || source.length === 0) {
    throw new HttpError(400, 'invalid_source', 'source (payment method token) is required.');
  }
  return { amount, currency, orderId, source };
}

router.post(
  '/payments',
  asyncHandler(async (req, res) => {
    // 1. Cheap, side-effect-free checks first. Invalid requests never touch the key table.
    const userId = requireUser(req);
    const key = readIdempotencyKey(req);
    const params = validatePaymentBody(req.body);

    // 2. Claim the key (or find out it's a duplicate).
    const requestHash = hashRequest(req.method, req.baseUrl + req.path, params);
    const claim = await acquireKey({ userId, key, method: req.method, path: req.baseUrl + req.path, requestHash });

    if (claim.action === 'replay') {
      res.set('Idempotent-Replayed', 'true');
      return res.status(claim.status).json(claim.body);
    }

    // 3. We own the key: run (or resume) the payment.
    const result = await runPayment({
      keyRow: claim.keyRow,
      lockToken: claim.lockToken,
      params: { userId, ...params },
    });
    return res.status(result.status).json(result.body);
  }),
);

router.get(
  '/payments',
  asyncHandler(async (req, res) => {
    const userId = requireUser(req);
    const { orderId } = req.query;
    const { rows } = orderId
      ? await pool.query('SELECT * FROM payments WHERE user_id = $1 AND order_id = $2 ORDER BY created_at', [userId, orderId])
      : await pool.query('SELECT * FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [userId]);
    res.json({ payments: rows.map(toApi) });
  }),
);

router.get(
  '/payments/:id',
  asyncHandler(async (req, res) => {
    const userId = requireUser(req);
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new HttpError(404, 'not_found', 'Payment not found.');
    const { rows } = await pool.query('SELECT * FROM payments WHERE id = $1 AND user_id = $2', [req.params.id, userId]);
    if (!rows[0]) throw new HttpError(404, 'not_found', 'Payment not found.');
    res.json({ payment: toApi(rows[0]) });
  }),
);

module.exports = router;