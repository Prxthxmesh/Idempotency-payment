// naive.js - a payment API with NO idempotency. Written to show the bug. Never ship this.
const crypto = require('node:crypto');
const express = require('express');

const app = express();
app.use(express.json());

app.post('/pay', async (req, res) => {
  const { amount, currency, orderId } = req.body;
  try {
    const providerRes = await fetch('http://localhost:4000/v1/charges', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // A brand-new key on every call = the provider cannot recognise a repeat.
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ amount, currency, source: 'tok_visa', metadata: { userId: 'naive', orderId } }),
      signal: AbortSignal.timeout(2000), // give up after 2 seconds
    });
    const charge = await providerRes.json();
    res.status(providerRes.status).json(charge);
  } catch (err) {
    res.status(504).json({ error: 'Provider timed out. Did the money move? We have no idea.' });
  }
});

app.listen(3000, () => console.log('Naive API on :3000'));