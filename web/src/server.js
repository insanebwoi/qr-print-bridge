const path = require('path');
const express = require('express');
const config = require('./config');
const { startSweeper, log } = require('./lifecycle');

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
      "script-src 'self' 'unsafe-inline' https://checkout.razorpay.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https://*.razorpay.com",
      "connect-src 'self' https://*.razorpay.com",
      "frame-src https://api.razorpay.com https://checkout.razorpay.com",
      "object-src 'none'", "base-uri 'self'",
    ].join('; '),
  });
  next();
});

const pub = path.join(__dirname, '..', 'public');
// Revalidate on every load (ETag), so a new version reaches customers at once.
app.use(express.static(pub, { index: false, maxAge: 0 }));

// The address inside each printer's QR code.
app.get('/p/:printerId', (req, res) => res.sendFile(path.join(pub, 'print.html')));
app.get('/', (req, res) => res.type('text').send(`${config.shopName}: scan the QR code on a printer to print.`));

app.use(require('./bridge'));
app.use(require('./customer'));
app.use(require('./admin'));

app.use((err, req, res, next) => {
  log('error', err);
  res.status(500).json({ error: 'Server error' });
});

if (require.main === module) {
  startSweeper();
  app.listen(config.port, () => {
    log(`listening on :${config.port}  public URL ${config.publicUrl}`);
    if (!config.adminPassword) log('ADMIN_PASSWORD not set — admin page is off');
    if (!config.paymentsConfigured) log(config.fakePayments ? 'TEST MODE: payments are simulated' : 'Razorpay keys not set — payment is unavailable');
  });
}

module.exports = app;
