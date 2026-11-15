// Error types used across the app.

/** An error that maps directly to an HTTP response. */
class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }

  toBody() {
    return { error: { code: this.code, message: this.message } };
  }
}

/** Our lock on an idempotency key was taken over by another request (we were too slow). */
class LockLostError extends HttpError {
  constructor() {
    super(409, 'idempotency_lock_lost', 'Another request took over this Idempotency-Key. Retry to get the result.', {
      'Retry-After': '1',
    });
  }
}

/** Provider said no, for good (e.g. card declined). Retrying will not help. */
class ProviderDeclinedError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Provider rejected the request as invalid. Retrying will not help. */
class ProviderRejectedError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Timeout, network error or 5xx. We do NOT know if the charge happened. Safe to retry with the same key. */
class ProviderTransientError extends Error {}

module.exports = {
  HttpError,
  LockLostError,
  ProviderDeclinedError,
  ProviderRejectedError,
  ProviderTransientError,
};