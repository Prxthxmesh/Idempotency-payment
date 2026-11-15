// Reconcile job: finishes payments whose request died halfway
// (client gave up, server crashed, provider kept timing out).
// Run it every minute (cron / EventBridge Scheduler / Kubernetes CronJob).
//
// It is safe to run many copies at once: FOR UPDATE SKIP LOCKED + lock tokens ensure
// each stuck key is processed by only one worker, and the provider call reuses the same
// idempotency key (payments.id), so it can never double-charge.
const { pool } = require('../db');
const config = require('../config');
const { runPayment } = require('../services/paymentService');

const BATCH_SIZE = 50;
const MIN_AGE_SECONDS = 60; // give the client's own retries a chance first

async function claimStuckKeys() {
  const { rows } = await pool.query(
    `UPDATE idempotency_keys
        SET lock_token = gen_random_uuid(), locked_at = now(), last_run_at = now()
      WHERE id IN (
            SELECT id
              FROM idempotency_keys
             WHERE recovery_point = 'payment_created'
               AND (locked_at IS NULL OR locked_at < now() - make_interval(secs => $1))
               AND last_run_at < now() - make_interval(secs => $2)
             ORDER BY last_run_at
             LIMIT $3
             FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [config.idempotency.lockTimeoutSeconds, MIN_AGE_SECONDS, BATCH_SIZE],
  );
  return rows;
}

async function main() {
  const keys = await claimStuckKeys();
  console.log(`reconcile: claimed ${keys.length} stuck payment(s)`);

  for (const keyRow of keys) {
    try {
      // params are only needed for the 'started' step; at 'payment_created' everything
      // is read from the payments row.
      const result = await runPayment({ keyRow, lockToken: keyRow.lock_token, params: null });
      console.log(`reconcile: key ${keyRow.id} -> ${result.status}`);
    } catch (err) {
      console.warn(`reconcile: key ${keyRow.id} still not done (${err.code || err.message}); will retry next run`);
    }
  }
}

main()
  .catch((err) => {
    console.error('reconcile failed', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());