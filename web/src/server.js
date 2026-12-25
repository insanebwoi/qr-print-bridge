const fs = require('fs');
const path = require('path');
const express = require('express');
const config = require('./config');
const db = require('./db');
const storage = require('./storage');
const { sweep, log } = require('./lifecycle');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // correct client IPs behind a hosting proxy / Cloudflare

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://checkout.razorpay.com https://cdnjs.cloudflare.com",
      "worker-src 'self' blob: https://cdnjs.cloudflare.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https://*.razorpay.com",
      "connect-src 'self' https://*.razorpay.com",
      "frame-src https://api.razorpay.com https://checkout.razorpay.com",
      "manifest-src 'self'", "object-src 'none'", "base-uri 'self'",
    ].join('; '),
  });
  next();
});

const pub = path.join(__dirname, '..', 'public');
// Revalidate on every load (ETag), so a new version reaches customers at once.
app.use(express.static(pub, { index: false, maxAge: 0 }));

/** What still needs setting up, shown on the home page and returned with errors. */
function setupProblems() {
  const p = [];
  if (!config.dbUrl) p.push('Database: add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN (Vercel → Settings → Environment Variables, or connect Turso from the Vercel Marketplace).');
  if (config.onVercel && storage.kind !== 'vercel-blob') p.push('File storage: create a Blob store (Vercel → Storage → Blob, access Private) and connect it to this project, which adds BLOB_READ_WRITE_TOKEN.');
  if (!config.adminPassword) p.push('Admin: add ADMIN_PASSWORD.');
  if (!config.paymentsConfigured && !config.fakePayments) p.push('Payments: add UPI_ID (and UPI_NAME) for direct UPI, and/or RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET for Razorpay.');
  return p;
}

// The address inside each printer's QR code. (On Vercel, vercel.json serves this page directly.)
const printHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'print.html'), 'utf8');
app.get('/p/:printerId', (req, res) => res.type('html').send(printHtml));

// Setup checklist (what is still missing), as plain text.
app.get('/setup', (req, res) => {
  const problems = setupProblems();
  if (!problems.length) return res.type('text').send(`${config.shopName}: setup complete.`);
  res.type('text').send(`${config.shopName} — setup not finished:\n\n- ${problems.join('\n- ')}\n\nAfter adding settings, redeploy.`);
});

// Home page: the landing page payment gateways review.
app.use(require('./home'));

// Terms, privacy, refund and contact pages: static text, no database needed.
app.use(require('./legal'));

// Every other route needs the database; create tables on first use and explain if it isn't set up.
app.use(async (req, res, next) => {
  try {
    await db.init();
    next();
  } catch (e) {
    log('database error', e.message);
    res.status(503).json({ error: 'The service is not set up yet.', setup: setupProblems(), detail: e.message });
  }
});
app.use((req, res, next) => {
  // Without Blob storage on Vercel, uploads would be lost between requests.
  if (config.onVercel && storage.kind !== 'vercel-blob' && req.method === 'POST' && req.path.startsWith('/api/printers/')) {
    return res.status(503).json({ error: 'File storage is not set up yet.', setup: setupProblems() });
  }
  next();
});

app.use(require('./bridge'));
app.use(require('./customer'));
app.use(require('./admin'));

app.use((err, req, res, next) => {
  log('error', err);
  res.status(500).json({ error: 'Server error' });
});

if (require.main === module) {
  // Locally there is a long-running process, so a simple timer does the cleanup.
  db.init().then(() => sweep()).catch((e) => log('startup', e.message));
  setInterval(() => sweep().catch((e) => log('sweep error', e.message)), 60_000);
  app.listen(config.port, () => {
    log(`listening on :${config.port}  public URL ${config.publicUrl}`);
    if (!config.adminPassword) log('ADMIN_PASSWORD not set — admin page is off');
    for (const p of setupProblems()) log('setup:', p);
    if (config.fakePayments && !config.paymentsConfigured) log('TEST MODE: payments are simulated');
  });
}

module.exports = app;
