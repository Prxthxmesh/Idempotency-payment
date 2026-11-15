// The payment flow, written as a resumable state machine:
//
//   started --(tx: insert payment 'pending')--> payment_created --(call provider)--> finished
//
// Each arrow is one atomic step. If the process dies anywhere, the next retry (or the
// reconcile job) resumes from the saved recovery_point instead of starting over.
const { pool, withTransaction } = require('../db');
const { setRecoveryPoint, finishKey, releaseKey } = require('../idempotency');
const { createCharge } = require('../provider/providerClient');
const {
  HttpError,
  ProviderDeclinedError,
  ProviderRejectedError,
  ProviderTransientError,
} = require('../errors');

function toApi(payment) {
  return {
    id: payment.id,
    orderId: payment.order_id,
    amount: Number(payment.amount_minor),
    currency: payment.currency,
    status: payment.status,
    providerChargeId: payment.provider_charge_id,
    failureReason: payment.failure_reason,
    createdAt: new Date(payment.created_at).toISOString(),
  };
}

/** Step 1 (started -> payment_created): record the intent to pay, in one transaction. */
async function createPaymentRecord(keyRow, lockToken, params) {
  return withTransaction(async (client) => {
    await client.query('SAVEPOINT before_insert');
    try {
      await client.query(
        `INSERT INTO payments
           (idempotency_key_id, user_id, order_id, amount_minor, currency, payment_method_token, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending')`,
        [keyRow.id, params.userId, params.orderId, params.amount, params.currency, params.source],
      );
    } catch (err) {
      if (err.code === '23505' && err.constraint === 'uq_payments_active_order') {
        // Business-level duplicate: this order already has a pending/successful payment.
        // This is a final answer for THIS key, so we save it and replay it on retries.
        await client.query('ROLLBACK TO SAVEPOINT before_insert');
        const body = {
          error: {
            code: 'order_already_paid',
            message: `Order ${params.orderId} already has a pending or successful payment.`,
          },
        };
        const stored = await finishKey(client, keyRow.id, lockToken, 409, body);
        return { done: true, status: 409, body: stored };
      }
      throw err;
    }
    await setRecoveryPoint(client, keyRow.id, lockToken, 'payment_created');
    return { done: false };
  });
}

/** Step 2 (payment_created -> finished): charge via provider, then save the outcome. */
async function chargeAndFinish(keyRow, lockToken) {
  const { rows } = await pool.query('SELECT * FROM payments WHERE idempotency_key_id = $1', [keyRow.id]);
  const payment = rows[0];
  if (!payment) throw new Error(`No payment for idempotency key ${keyRow.id}`);

  let update;
  try {
    // payment.id is stable across retries and crashes, so the provider dedupes for us.
    const charge = await createCharge({
      amountMinor: Number(payment.amount_minor),
      currency: payment.currency,
      source: payment.payment_method_token,
      metadata: { userId: payment.user_id, orderId: payment.order_id, paymentId: payment.id },
      idempotencyKey: payment.id,
    });
    update = { status: 'succeeded', chargeId: charge.id, reason: null, httpStatus: 201 };
  } catch (err) {
    if (err instanceof ProviderDeclinedError) {
      update = { status: 'failed', chargeId: null, reason: err.code, httpStatus: 402 };
    } else if (err instanceof ProviderRejectedError) {
      update = { status: 'failed', chargeId: null, reason: err.code, httpStatus: 502 };
    } else {
      throw err; // transient: leave payment 'pending', let a retry resume
    }
  }

  return withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE payments
          SET status = $2, provider_charge_id = $3, failure_reason = $4, updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [payment.id, update.status, update.chargeId, update.reason],
    );
    const saved = toApi(result.rows[0]);
    const body =
      update.status === 'succeeded'
        ? { payment: saved }
        : { error: { code: update.reason, message: 'Payment failed.' }, payment: saved };

    // Same transaction: payment status and saved response can never disagree.
    const stored = await finishKey(client, keyRow.id, lockToken, update.httpStatus, body);
    return { status: update.httpStatus, body: stored };
  });
}

/**
 * Runs (or resumes) the payment for a key we hold the lock on.
 * Returns { status, body } - the final response that was saved for replay.
 */
async function runPayment({ keyRow, lockToken, params }) {
  let recoveryPoint = keyRow.recovery_point;
  try {
    if (recoveryPoint === 'started') {
      const step = await createPaymentRecord(keyRow, lockToken, params);
      if (step.done) return { status: step.status, body: step.body };
      recoveryPoint = 'payment_created';
    }
    if (recoveryPoint === 'payment_created') {
      return await chargeAndFinish(keyRow, lockToken);
    }
    throw new Error(`Unexpected recovery point: ${recoveryPoint}`);
  } catch (err) {
    // Release the lock so the client's retry can resume right away
    // (instead of waiting for the lock timeout).
    await releaseKey(keyRow.id, lockToken).catch(() => {});
    if (err instanceof ProviderTransientError) {
      throw new HttpError(503, 'provider_unavailable', 'Payment provider is unavailable. Retry with the SAME Idempotency-Key.', {
        'Retry-After': '2',
      });
    }
    throw err;
  }
}

module.exports = { runPayment, toApi };