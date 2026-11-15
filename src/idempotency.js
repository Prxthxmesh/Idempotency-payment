// Core idempotency logic: validate the key, fingerprint the request,
// claim (lock) the key, and save / replay the final response.
const crypto = require('node:crypto');
const { pool, withTransaction } = require('./db');
const config = require('./config');
const { HttpError, LockLostError } = require('./errors');

const KEY_PATTERN = /^[A-Za-z0-9_-]{16,255}$/;

/** Reads and validates the Idempotency-Key header. */
function readIdempotencyKey(req) {
  const key = req.get('Idempotency-Key');
  if (!key) {
    throw new HttpError(400, 'idempotency_key_required', 'Idempotency-Key header is required for this endpoint (use a UUID v4).');
  }
  if (!KEY_PATTERN.test(key)) {
    throw new HttpError(400, 'idempotency_key_invalid', 'Idempotency-Key must be 16-255 chars of letters, digits, "-" or "_".');
  }
  return key;
}


/** JSON.stringify with sorted object keys, so {a:1,b:2} and {b:2,a:1} hash the same. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 fingerprint of the request. */
function hashRequest(method, path, body) {
  return crypto.createHash('sha256').update(`${method}\n${path}\n${canonicalJson(body)}`).digest('hex');
}



/**
 * Claims the idempotency key. Returns one of:
 *   { action: 'proceed', keyRow, lockToken }  -> this request owns the key; do the work
 *   { action: 'replay',  status, body }       -> already finished; send the saved response
 * Throws:
 *   409 if another request is working on the same key right now
 *   422 if the key was used before with a different request
 */
async function acquireKey({ userId, key, method, path, requestHash }) {
  const lockToken = crypto.randomUUID();
  const { keyTtlHours, lockTimeoutSeconds } = config.idempotency;

  return withTransaction(async (client) => {
    // 1. Try to create the key. The UNIQUE(user_id, idempotency_key) constraint makes this
    //    race-free: if 10 identical requests arrive at once, exactly one INSERT wins.
    const inserted = await client.query(
      `INSERT INTO idempotency_keys
         (user_id, idempotency_key, request_method, request_path, request_hash,
          lock_token, locked_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now(), now() + make_interval(hours => $7))
       ON CONFLICT (user_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [userId, key, method, path, requestHash, lockToken, keyTtlHours],
    );
    if (inserted.rowCount === 1) {
      return { action: 'proceed', keyRow: inserted.rows[0], lockToken };
    }

    // 2. Key already exists. Lock the row so concurrent duplicates queue up here.
    const { rows } = await client.query(
      `SELECT *,
              (locked_at IS NOT NULL
               AND locked_at > now() - make_interval(secs => $3)) AS lock_active
         FROM idempotency_keys
        WHERE user_id = $1 AND idempotency_key = $2
        FOR UPDATE`,
      [userId, key, lockTimeoutSeconds],
    );
    const existing = rows[0];
    if (!existing) {
      // Deleted by the cleanup job between our INSERT and SELECT. Extremely rare.
      throw new HttpError(409, 'idempotency_key_conflict', 'Please retry.', { 'Retry-After': '1' });
    }

    // 3. Same key, different request => client bug. Never silently reuse.
    if (
      existing.request_hash !== requestHash ||
      existing.request_method !== method ||
      existing.request_path !== path
    ) {
      throw new HttpError(
        422,
        'idempotency_key_reused',
        'This Idempotency-Key was already used with a different request. Generate a new key for a new request.',
      );
    }

    // 4. Already done => replay the exact same response.
    if (existing.recovery_point === 'finished') {
      return { action: 'replay', status: existing.response_code, body: existing.response_body };
    }

    // 5. Another request is working on it right now => tell the client to retry shortly.
    if (existing.lock_active) {
      throw new HttpError(
        409,
        'request_in_progress',
        'A request with this Idempotency-Key is still being processed. Retry shortly.',
        { 'Retry-After': '1' },
      );
    }

    // 6. Not finished and not locked (previous attempt failed or crashed) => take over
    //    and continue from the saved recovery_point.
    const takeover = await client.query(
      `UPDATE idempotency_keys
          SET lock_token = $2, locked_at = now(), last_run_at = now()
        WHERE id = $1
        RETURNING *`,
      [existing.id, lockToken],
    );
    return { action: 'proceed', keyRow: takeover.rows[0], lockToken };
  });
}




/** Moves the key to the next recovery point. Fenced: fails if we no longer hold the lock. */
async function setRecoveryPoint(client, keyId, lockToken, recoveryPoint) {
  const result = await client.query(
    `UPDATE idempotency_keys
        SET recovery_point = $3, last_run_at = now()
      WHERE id = $1 AND lock_token = $2`,
    [keyId, lockToken, recoveryPoint],
  );
  if (result.rowCount !== 1) throw new LockLostError();
}

/**
 * Saves the final response and releases the lock. Fenced like setRecoveryPoint.
 * Returns the body exactly as stored (JSONB normalises key order), so the first
 * response and every replay are byte-identical.
 */
async function finishKey(client, keyId, lockToken, status, body) {
  const result = await client.query(
    `UPDATE idempotency_keys
        SET recovery_point = 'finished',
            response_code  = $3,
            response_body  = $4,
            lock_token     = NULL,
            locked_at      = NULL,
            last_run_at    = now()
      WHERE id = $1 AND lock_token = $2
      RETURNING response_body`,
    [keyId, lockToken, status, JSON.stringify(body)],
  );
  if (result.rowCount !== 1) throw new LockLostError();
  return result.rows[0].response_body;
}

/** Releases the lock WITHOUT finishing, so a retry can resume immediately. */
async function releaseKey(keyId, lockToken) {
  await pool.query(
    `UPDATE idempotency_keys
        SET lock_token = NULL, locked_at = NULL
      WHERE id = $1 AND lock_token = $2`,
    [keyId, lockToken],
  );
}

module.exports = {
  readIdempotencyKey,
  canonicalJson,
  hashRequest,
  acquireKey,
  setRecoveryPoint,
  finishKey,
  releaseKey,
};