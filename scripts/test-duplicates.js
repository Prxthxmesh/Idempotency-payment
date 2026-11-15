// End-to-end test: hammers the API with duplicates and chaos, then checks
// the only thing that matters: each order was charged exactly once.
// Needs the API (npm start) and the mock provider (npm run provider) running.
const crypto = require('node:crypto');

const API = process.env.API_URL || 'http://localhost:3000';
const PROVIDER = process.env.PROVIDER_URL || 'http://localhost:4000';
const USER = 'user_test';
const RUN = Date.now().toString(36);

let failures = 0;
function check(name, condition, detail = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${!condition && detail ? `\n      ${detail}` : ''}`);
  if (!condition) failures++;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const newKey = () => crypto.randomUUID();

async function pay(body, key, { userId = USER } = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-User-Id': userId };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${API}/payments`, { method: 'POST', headers, body: JSON.stringify(body) });
  return {
    status: res.status,
    body: await res.json(),
    replayed: res.headers.get('Idempotent-Replayed') === 'true',
    retryAfter: Number(res.headers.get('Retry-After') || 0),
  };
}

/**
 * How a well-behaved client calls a payment API:
 * generate the key ONCE, then retry with the SAME key on 409-in-progress / 5xx / network errors.
 */
async function payWithRetry(body, key, maxAttempts = 20) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await pay(body, key);
    } catch (err) {
      res = { status: 0, body: { error: { code: 'network_error' } } }; // network error: retry
    }
    const retryable =
      res.status === 0 ||
      res.status >= 500 ||
      (res.status === 409 && ['request_in_progress', 'idempotency_lock_lost', 'idempotency_key_conflict'].includes(res.body.error?.code));
    if (!retryable || attempt >= maxAttempts) return res;
    const waitMs = res.retryAfter ? res.retryAfter * 1000 : Math.min(4000, 200 * 2 ** attempt);
    await sleep(waitMs * (0.5 + Math.random() / 2)); // jitter
  }
}

async function paymentsForOrder(orderId) {
  const res = await fetch(`${API}/payments?orderId=${encodeURIComponent(orderId)}`, { headers: { 'X-User-Id': USER } });
  return (await res.json()).payments;
}

// Ask the provider how many times money actually moved for this order.
async function providerChargesFor(orderId, userId = USER) {
  const { charges } = await (await fetch(`${PROVIDER}/v1/charges`)).json();
  return charges.filter((c) => c.metadata?.orderId === orderId && c.metadata?.userId === userId);
}

async function main() {
  const order = (n) => `order_${RUN}_${n}`;
  const body = (orderId, extra = {}) => ({ amount: 49900, currency: 'INR', orderId, source: 'tok_visa', ...extra });

  console.log('\n--- Validation ---');
  const noKey = await pay(body(order('nokey')), null);
  check('missing Idempotency-Key -> 400', noKey.status === 400, JSON.stringify(noKey.body));
  const badAmount = await pay(body(order('bad'), { amount: 10.5 }), newKey());
  check('fractional amount -> 400', badAmount.status === 400, JSON.stringify(badAmount.body));

  console.log('\n--- 20 identical requests at the same instant (double-click / retry storm) ---');
  const k1 = newKey();
  const o1 = order('burst');
  const burst = await Promise.all(Array.from({ length: 20 }, () => pay(body(o1), k1)));
  const counts = burst.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});
  console.log('      status counts:', counts);
  const final1 = await payWithRetry(body(o1), k1);
  check('eventually 201', final1.status === 201, JSON.stringify(final1.body));
  const p1 = await paymentsForOrder(o1);
  check('exactly 1 payment row for the order', p1.length === 1, `got ${p1.length}`);
  const c1 = await providerChargesFor(o1);
  check('exactly 1 charge at the provider', c1.length === 1, `got ${c1.length}`);
  const okBodies = burst.filter((r) => r.status === 201).map((r) => r.body.payment.id);
  check('every 201 returned the same payment id', okBodies.every((id) => id === final1.body.payment.id));

  console.log('\n--- Replay ---');
  const replay = await pay(body(o1), k1);
  check('retry after success -> same status', replay.status === 201);
  check('retry after success -> same body', JSON.stringify(replay.body) === JSON.stringify(final1.body));
  check('retry after success -> Idempotent-Replayed: true', replay.replayed);
  const original = burst.find((r) => r.status === 201 && !r.replayed) || final1;
  check('replay is byte-identical to the original response', JSON.stringify(original.body) === JSON.stringify(replay.body));

  console.log('\n--- Misuse ---');
  const reused = await pay(body(o1, { amount: 99900 }), k1);
  check('same key, different amount -> 422', reused.status === 422, JSON.stringify(reused.body));
  const otherUser = await pay(body(o1), k1, { userId: 'someone_else' });
  check('same key from another user is independent (keys are per user)', otherUser.status !== 422 && !otherUser.replayed, `${otherUser.status}`);
  const newKeySameOrder = await payWithRetry(body(o1), newKey());
  check('new key for an already-paid order -> 409 order_already_paid', newKeySameOrder.status === 409 && newKeySameOrder.body.error.code === 'order_already_paid', JSON.stringify(newKeySameOrder.body));

  console.log('\n--- Declines are final and replayed ---');
  const o2 = order('decline');
  const k2 = newKey();
  const d1 = await payWithRetry(body(o2, { source: 'tok_decline' }), k2);
  check('declined card -> 402', d1.status === 402, JSON.stringify(d1.body));
  const d2 = await pay(body(o2, { source: 'tok_decline' }), k2);
  check('retry of decline -> same 402, replayed', d2.status === 402 && d2.replayed);
  const d3 = await payWithRetry(body(o2), newKey());
  check('new key + good card after decline -> 201', d3.status === 201, JSON.stringify(d3.body));

  console.log('\n--- Chaos: 25 orders x 3 concurrent clients, provider failing & losing responses ---');
  const orders = Array.from({ length: 25 }, (_, i) => ({ orderId: order(`chaos_${i}`), key: newKey() }));
  const results = await Promise.all(
    orders.flatMap(({ orderId, key }) => [1, 2, 3].map(() => payWithRetry(body(orderId), key))),
  );
  const non201 = results.filter((r) => r.status !== 201);
  check('all 75 calls ended in 201', non201.length === 0, JSON.stringify(non201.slice(0, 3)));
  let doubleCharged = 0;
  let notCharged = 0;
  for (const { orderId } of orders) {
    const payments = await paymentsForOrder(orderId);
    const charges = await providerChargesFor(orderId);
    if (charges.length > 1 || payments.length > 1) doubleCharged++;
    if (charges.length === 0) notCharged++;
  }
  check('no order charged twice', doubleCharged === 0, `${doubleCharged} orders double-charged`);
  check('every order charged once', notCharged === 0, `${notCharged} orders not charged`);

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});