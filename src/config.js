// All settings in one place, read from environment variables (see .env).
function num(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (Number.isNaN(value)) throw new Error(`Env var ${name} must be a number, got "${raw}"`);
  return value;
}

module.exports = {
  databaseUrl: process.env.DATABASE_URL || 'postgres://app:app@localhost:5432/payments',
  port: num('PORT', 3000),

  idempotency: {
    keyTtlHours: num('IDEMPOTENCY_KEY_TTL_HOURS', 24),
    lockTimeoutSeconds: num('IDEMPOTENCY_LOCK_TIMEOUT_SECONDS', 30),
  },

  provider: {
    url: process.env.PROVIDER_URL || 'http://localhost:4000',
    port: num('PROVIDER_PORT', 4000),
    timeoutMs: num('PROVIDER_TIMEOUT_MS', 2000),
    maxAttempts: num('PROVIDER_MAX_ATTEMPTS', 3),
    failureRate: num('PROVIDER_FAILURE_RATE', 0),
    lostResponseRate: num('PROVIDER_LOST_RESPONSE_RATE', 0),
  },
};