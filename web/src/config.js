const fs = require('fs');
const path = require('path');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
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
    keyId: env.RAZORPAY_KEY_ID || '',
    keySecret: env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || '',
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
config.upiConfigured = /^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/.test(config.upi.vpa);
// PAYMENT_MODE=upi | razorpay. Default: UPI if a UPI ID is set, else Razorpay.
config.paymentMode = env.PAYMENT_MODE === 'razorpay' || env.PAYMENT_MODE === 'upi'
  ? env.PAYMENT_MODE : (config.upiConfigured ? 'upi' : 'razorpay');
config.paymentsConfigured = config.paymentMode === 'upi' ? config.upiConfigured : config.razorpayConfigured;

module.exports = config;
