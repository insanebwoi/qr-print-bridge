const fs = require('fs');
const path = require('path');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
/** First non-empty value among several setting names (people name the Razorpay keys in different ways). */
const pick = (...names) => {
  for (const n of names) { const v = String(env[n] ?? '').trim().replace(/^["']|["']$/g, ''); if (v) return { name: n, value: v }; }
  return { name: '', value: '' };
};
const rzpId = pick('RAZORPAY_KEY_ID', 'RAZORPAY_KEY', 'RAZORPAY_API_KEY', 'RAZORPAY_ID', 'RAZORPAY_KEYID', 'RZP_KEY_ID');
const rzpSecret = pick('RAZORPAY_KEY_SECRET', 'RAZORPAY_SECRET', 'RAZORPAY_API_SECRET', 'RAZORPAY_SECRET_KEY', 'RAZORPAY_SECRET_TOKEN', 'RZP_KEY_SECRET');
const rzpHook = pick('RAZORPAY_WEBHOOK_SECRET', 'RAZORPAY_WEBHOOK', 'RZP_WEBHOOK_SECRET');
const payMode = String(env.PAYMENT_MODE || '').trim().toLowerCase();
const rupeesToPaise = (v, d) => Math.round(Number(v ?? d) * 100);

const onVercel = Boolean(env.VERCEL);
const dataDir = path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data'));

const config = {
  onVercel,
  port: Number(env.PORT || 3000),
  // The address customers' phones open from the QR code, e.g. https://print.yourapp.in
  publicUrl: (env.PUBLIC_URL
    || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : '')
    || `http://localhost:${env.PORT || 3000}`).replace(/\/+$/, ''),
  dataDir,
  // Turso on Vercel; a local SQLite file otherwise.
  dbUrl: env.TURSO_DATABASE_URL || env.LIBSQL_URL || (onVercel ? '' : `file:${path.join(dataDir, 'print.db')}`),
  dbToken: env.TURSO_AUTH_TOKEN || env.LIBSQL_AUTH_TOKEN || '',
  // Vercel functions accept request bodies up to ~4.5 MB.
  // How long the bridge's "any job?" request waits. Kept short on Vercel.
  longPollSec: Number(env.LONG_POLL_SEC || (onVercel ? 8 : 25)),
  adminPassword: env.ADMIN_PASSWORD || '',
  razorpay: {
    keyId: rzpId.value,
    keySecret: rzpSecret.value,
    webhookSecret: rzpHook.value,
  },
  // Direct UPI (no gateway, no fee): the customer pays your UPI ID and a phone running the
  // Print Bridge app with "Payment listener" on reads the "money received" notification.
  upi: {
    vpa: (env.UPI_ID || '').trim(),
    name: (env.UPI_NAME || env.SHOP_NAME || 'QR Print').trim(),
    // Customers get this long to pay before the UPI request expires.
    payWindowMs: 10 * 60_000,
  },
  // Lets you test the whole flow without real money. Never turn this on for real customers.
  fakePayments: env.DEV_FAKE_PAYMENTS === '1',
  shopName: env.SHOP_NAME || 'QR Print',
  defaultBwRate: rupeesToPaise(env.DEFAULT_BW_RATE, 3),
  defaultColorRate: rupeesToPaise(env.DEFAULT_COLOR_RATE, 10),
  maxUploadMb: Number(env.MAX_UPLOAD_MB || (onVercel ? 4 : 25)),
  maxPagesPerOrder: Number(env.MAX_PAGES_PER_ORDER || 100),
  maxCopies: Number(env.MAX_COPIES || 20),
  // A printer counts as online if it sent a heartbeat this recently.
  heartbeatTimeoutMs: 90_000,
  unpaidExpiryMs: 60 * 60_000,     // unpaid uploads are deleted after 60 min
  paidPickupTimeoutMs: 20 * 60_000, // paid but never picked up by the bridge -> refund
  stuckAfterMs: 30 * 60_000,        // sent to the bridge but no result -> flag for a human
};

config.razorpayConfigured = Boolean(config.razorpay.keyId && config.razorpay.keySecret);
config.razorpayLive = config.razorpay.keyId.startsWith('rzp_live_');
config.upiConfigured = /^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/.test(config.upi.vpa);
// PAYMENT_MODE=upi | razorpay | both. Default: every method that has its settings filled in.
const wanted = { upi: ['upi'], razorpay: ['razorpay'], both: ['upi', 'razorpay'] }[payMode] || ['upi', 'razorpay'];
config.paymentMethods = wanted.filter((m) => (m === 'upi' ? config.upiConfigured : config.razorpayConfigured));
config.paymentMode = config.paymentMethods.length === 2 ? 'both'
  : config.paymentMethods[0] || (payMode === 'upi' ? 'upi' : payMode === 'razorpay' ? 'razorpay' : (config.upiConfigured ? 'upi' : 'razorpay'));
config.paymentsConfigured = config.paymentMethods.length > 0;
// What the server actually received, for the admin page (names and key type only, never secret values).
config.paymentDiag = {
  paymentMode: env.PAYMENT_MODE === undefined ? null : String(env.PAYMENT_MODE),
  upiId: config.upiConfigured, upiRaw: Boolean(config.upi.vpa),
  keyIdName: rzpId.name, keyKind: !rzpId.value ? '' : rzpId.value.startsWith('rzp_live_') ? 'live' : rzpId.value.startsWith('rzp_test_') ? 'test' : 'unknown',
  secretName: rzpSecret.name, webhookName: rzpHook.name,
  otherRazorpayNames: Object.keys(env).filter((k) => /razor|rzp/i.test(k) && ![rzpId.name, rzpSecret.name, rzpHook.name].includes(k)),
};
// Shown on the terms, refund and contact pages (Razorpay checks these before turning on live payments).
config.contact = {
  email: (env.CONTACT_EMAIL || '').trim(),
  phone: (env.CONTACT_PHONE || '').trim(),
  address: (env.SHOP_ADDRESS || '').trim(),
  owner: (env.BUSINESS_NAME || env.SHOP_NAME || 'QR Print').trim(),
};

module.exports = config;
