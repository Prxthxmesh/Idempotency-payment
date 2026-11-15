// Cleanup job: deletes expired idempotency keys in small batches
// (big single DELETEs lock rows for long and bloat WAL). Run hourly.
//
// Deleted:  finished keys past expires_at, and expired 'started' keys that never
//           created a payment (nothing happened, so nothing to remember).
// Kept:     'payment_created' keys - the reconcile job must finish those first.
const { pool } = require('../db');
const config = require('../config');

const BATCH_SIZE = 1000;

async function main() {
  let total = 0;
  for (;;) {
    const { rowCount } = await pool.query(
      `DELETE FROM idempotency_keys
        WHERE id IN (
              SELECT id
                FROM idempotency_keys
               WHERE expires_at < now()
                 AND (recovery_point = 'finished'
                      OR (recovery_point = 'started'
                          AND (locked_at IS NULL OR locked_at < now() - make_interval(secs => $1))))
               LIMIT $2
               FOR UPDATE SKIP LOCKED)`,
      [config.idempotency.lockTimeoutSeconds, BATCH_SIZE],
    );
    total += rowCount;
    if (rowCount < BATCH_SIZE) break;
  }
  console.log(`cleanup: deleted ${total} expired idempotency key(s)`);
}

main()
  .catch((err) => {
    console.error('cleanup failed', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());