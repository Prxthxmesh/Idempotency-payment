-- 001_init.sql
-- Two tables:
--   idempotency_keys : one row per (user, Idempotency-Key). Remembers the request
--                      fingerprint, who is currently working on it (lock), how far
--                      it got (recovery_point) and the final response to replay.
--   payments         : the business record. Linked 1:1 to an idempotency key.

CREATE TABLE IF NOT EXISTS idempotency_keys (
    id               BIGSERIAL PRIMARY KEY,
    user_id          TEXT        NOT NULL,
    idempotency_key  TEXT        NOT NULL,

    -- Fingerprint of the original request. Same key + different request => 422.
    request_method   TEXT        NOT NULL,
    request_path     TEXT        NOT NULL,
    request_hash     TEXT        NOT NULL,

    -- State machine: started -> payment_created -> finished
    recovery_point   TEXT        NOT NULL DEFAULT 'started'
                     CHECK (recovery_point IN ('started', 'payment_created', 'finished')),

    -- Lock: which request currently owns this key. lock_token is a fencing token:
    -- every write checks it, so a request whose lock was taken over cannot overwrite.
    lock_token       UUID,
    locked_at        TIMESTAMPTZ,

    -- Saved final response, replayed for every retry once finished.
    response_code    INT,
    response_body    JSONB,

    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_run_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at       TIMESTAMPTZ NOT NULL,

    -- THE core guarantee: a key can exist only once per user.
    CONSTRAINT uq_idempotency_user_key UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS ix_idempotency_keys_expires_at
    ON idempotency_keys (expires_at);

CREATE INDEX IF NOT EXISTS ix_idempotency_keys_unfinished
    ON idempotency_keys (last_run_at)
    WHERE recovery_point <> 'finished';

CREATE TABLE IF NOT EXISTS payments (
    id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),

    -- 1:1 with the idempotency key. UNIQUE means one key can never create two payments.
    -- SET NULL lets the cleanup job delete old keys without deleting payments.
    idempotency_key_id    BIGINT      UNIQUE REFERENCES idempotency_keys (id) ON DELETE SET NULL,

    user_id               TEXT        NOT NULL,
    order_id              TEXT        NOT NULL,
    amount_minor          BIGINT      NOT NULL CHECK (amount_minor > 0),  -- paise / cents, never floats
    currency              CHAR(3)     NOT NULL,
    payment_method_token  TEXT        NOT NULL,

    status                TEXT        NOT NULL
                          CHECK (status IN ('pending', 'succeeded', 'failed')),
    provider_charge_id    TEXT        UNIQUE,
    failure_reason        TEXT,

    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Second line of defence (business-level idempotency):
-- an order can have at most ONE payment that is pending or succeeded,
-- even if a buggy client sends the same order with a brand-new Idempotency-Key.
-- Failed payments are excluded so the customer can retry with another card.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_active_order
    ON payments (user_id, order_id)
    WHERE status IN ('pending', 'succeeded');

CREATE INDEX IF NOT EXISTS ix_payments_pending
    ON payments (updated_at)
    WHERE status = 'pending';