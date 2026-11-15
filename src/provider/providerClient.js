// HTTP client for the payment provider (Stripe/Razorpay-like).
// Every call sends an Idempotency-Key, so retries can never double-charge.
const config = require('../config');
const {
  ProviderDeclinedError,
  ProviderRejectedError,
  ProviderTransientError,
} = require('../errors');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Exponential backoff with full jitter: random(0, base * 2^attempt), capped. */
function backoffMs(attempt, baseMs = 200, capMs = 2000) {
  return Math.floor(Math.random() * Math.min(capMs, baseMs * 2 ** attempt));
}

async function callOnce({ amountMinor, currency, source, metadata, idempotencyKey }) {
  let res;
  try {
    res = await fetch(`${config.provider.url}/v1/charges`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ amount: amountMinor, currency, source, metadata }),
      signal: AbortSignal.timeout(config.provider.timeoutMs),
    });
  } catch (err) {
    // Timeout or network error: the charge MAY have happened. Only a retry with the
    // same idempotency key can tell us safely.
    throw new ProviderTransientError(`Provider unreachable: ${err.name}: ${err.message}`);
  }

  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  if (res.status === 402) throw new ProviderDeclinedError(body.error?.code || 'card_declined', body.error?.message || 'Declined');
  if (res.status >= 500 || res.status === 429) throw new ProviderTransientError(`Provider returned ${res.status}`);
  throw new ProviderRejectedError(body.error?.code || 'provider_rejected', body.error?.message || `Provider returned ${res.status}`);
}

/**
 * Creates a charge. Retries transient failures with the SAME idempotency key.
 * Use a value that is stable for this payment (we use payments.id).
 */
async function createCharge(params) {
  const { maxAttempts } = config.provider;
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await callOnce(params);
    } catch (err) {
      if (!(err instanceof ProviderTransientError)) throw err; // declines are final
      lastError = err;
      if (attempt < maxAttempts - 1) await sleep(backoffMs(attempt));
    }
  }
  throw lastError;
}

module.exports = { createCharge };