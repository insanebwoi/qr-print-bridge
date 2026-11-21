const crypto = require('crypto');
const config = require('./config');

/**
 * Razorpay, called over its REST API (no SDK needed).
 * Money goes to the Razorpay account whose keys are in .env.
 */
const API = 'https://api.razorpay.com/v1';

function auth() {
  const { keyId, keySecret } = config.razorpay;
  return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
}

async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: auth(), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.description || `Razorpay error ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = {
  createOrder: (job) => call('POST', '/orders', {
    amount: job.amount,
    currency: 'INR',
    receipt: job.id,
    notes: { job_id: job.id, printer_id: job.printer_id },
  }),

  getPayment: (paymentId) => call('GET', `/payments/${encodeURIComponent(paymentId)}`),

  refund: (paymentId, amount, jobId) => call('POST', `/payments/${encodeURIComponent(paymentId)}/refund`, {
    amount, speed: 'normal', notes: { job_id: jobId },
  }),

  /** The checkout signature proves Razorpay really confirmed this payment for this order. */
  verifyCheckoutSignature(orderId, paymentId, signature) {
    const expected = crypto.createHmac('sha256', config.razorpay.keySecret)
      .update(`${orderId}|${paymentId}`).digest('hex');
    return safeEqualHex(expected, signature);
  },

  verifyWebhook(rawBody, signature) {
    if (!config.razorpay.webhookSecret) return false;
    const expected = crypto.createHmac('sha256', config.razorpay.webhookSecret).update(rawBody).digest('hex');
    return safeEqualHex(expected, signature);
  },
};
