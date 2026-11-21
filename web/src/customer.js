const express = require('express');
const multer = require('multer');
const config = require('./config');
const { printers, jobs } = require('./db');
const storage = require('./storage');
const pdf = require('./pdf');
const payments = require('./payments');
const upi = require('./upi');
const { markPaid, maybeSweep, log, testModeUntil } = require('./lifecycle');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 10 },
});

// Very small per-IP limit on uploads, so nobody can fill the disk.
const hits = new Map();
function rateLimit(req, res, next) {
  const key = req.ip;
  const t = Date.now();
  const list = (hits.get(key) || []).filter((x) => t - x < 10 * 60_000);
  if (list.length >= 30) return res.status(429).json({ error: 'Too many uploads. Please wait a few minutes.' });
  list.push(t); hits.set(key, list);
  next();
}

const rupees = (paise) => (paise / 100).toFixed(paise % 100 ? 2 : 0);

/** Public view of a printer, for the customer page. */
function printerView(p) {
  return {
    id: p.id, name: p.name, location: p.location,
    bwRate: p.bw_rate, colorRate: p.color_rate, hasColor: Boolean(p.has_color),
    idRate: printers.rate(p, 'idcard', false), idColorRate: printers.rate(p, 'idcard', true),
    photoRate: printers.rate(p, 'photo', true),
    photoMax: { passport: 25, stamp: 80 },
    online: printers.isOnline(p), ready: printers.canPrint(p),
    alerts: JSON.parse(p.status_json || '{}').reasons || [],
    maxCopies: config.maxCopies,
  };
}

/** Public view of a job, polled by the customer page. */
function jobView(j) {
  return {
    id: j.id, state: j.state, message: j.message,
    sourcePages: j.source_pages, printPages: j.print_pages, sheets: j.print_pages, pagesSpec: j.pages_spec,
    mode: j.mode || 'document', options: JSON.parse(j.options_json || '{}'),
    copies: j.copies, color: Boolean(j.color), amount: j.amount, amountText: rupees(j.amount),
    fileNames: j.file_names, payMethod: j.pay_method,
    refundRequested: Boolean(j.refund_vpa),
  };
}

async function findJob(req, res) {
  const j = await jobs.get(String(req.params.id));
  if (!j) { res.status(404).json({ error: 'Order not found' }); return null; }
  return j;
}

router.get('/api/config', async (req, res) => {
  const until = await testModeUntil();
  res.json({
    shopName: config.shopName, paymentsConfigured: config.paymentsConfigured, paymentMode: config.paymentMode,
    maxUploadMb: config.maxUploadMb, testMode: until > 0, testModeUntil: Number.isFinite(until) ? until : null,
  });
});

router.get('/api/printers/:id', async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p || !p.enabled) return res.status(404).json({ error: 'This printer QR is not active.' });
  res.json(printerView(p));
});

// 1. Upload: combine files into one PDF and count pages.
router.post('/api/printers/:id/jobs', rateLimit, (req, res, next) => {
  upload.array('files', 10)(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `Each file must be under ${config.maxUploadMb} MB.`
        : err.code === 'LIMIT_FILE_COUNT' ? 'Up to 10 files at a time.' : 'Upload failed.';
      return res.status(400).json({ error: msg });
    }
    next();
  });
}, async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p || !p.enabled) return res.status(404).json({ error: 'This printer QR is not active.' });
  if (!req.files?.length) return res.status(400).json({ error: 'Choose a file first.' });
  try {
    const doc = await pdf.combine(req.files);
    const pages = doc.getPageCount();
    if (pages > config.maxPagesPerOrder) {
      return res.status(400).json({ error: `Up to ${config.maxPagesPerOrder} pages per order. This has ${pages}.` });
    }
    const names = req.files.map((f) => f.originalname).join(', ').slice(0, 300);
    const id = await jobs.create(p.id, names, pages);
    await storage.put(id, 'source.pdf', Buffer.from(await doc.save()));
    res.json({ job: jobView(await jobs.get(id)) });
  } catch (e) {
    if (e instanceof pdf.UserError) return res.status(400).json({ error: e.message });
    log('upload error', e);
    res.status(500).json({ error: 'Could not read the file. Try a PDF or a photo.' });
  }
});

const MODES = ['document', 'small', 'idcard', 'photo'];

// 2. Options: print type, pages, copies, colour -> final PDF and price. Called on every change, for the live preview.
router.post('/api/jobs/:id/quote', express.json(), async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  if (!['uploaded', 'quoted'].includes(j.state)) return res.status(409).json({ error: 'This order can no longer be changed.' });
  const p = await printers.get(j.printer_id);
  const copies = Math.trunc(Number(req.body.copies || 1));
  if (!(copies >= 1 && copies <= config.maxCopies)) return res.status(400).json({ error: `Copies must be 1 to ${config.maxCopies}.` });
  const color = Boolean(req.body.color) && Boolean(p.has_color);
  const mode = MODES.includes(req.body.mode) ? req.body.mode : 'document';
  // Only the options that matter for this print type are kept.
  const options = {
    small: { perSheet: Number(req.body.perSheet) || 4 },
    idcard: { cardsPerSheet: Number(req.body.cardsPerSheet) || 1, turns: req.body.turns },
    photo: { photoSize: req.body.photoSize === 'stamp' ? 'stamp' : 'passport', photoCount: Number(req.body.photoCount) || 8, turns: req.body.turns },
    document: {},
  }[mode];
  try {
    const source = await storage.get(j.id, 'source.pdf');
    if (!source) return res.status(410).json({ error: 'This upload has expired. Please upload again.' });
    const out = await pdf.layout(source, j.source_pages, { mode, pages: req.body.pages, ...options });
    await storage.put(j.id, 'print.pdf', out.bytes);
    const amount = out.sheets * copies * printers.rate(p, mode, color);
    await jobs.set(j.id, {
      state: 'quoted', mode, options_json: JSON.stringify(options), pages_spec: String(req.body.pages || 'all').slice(0, 100),
      print_pages: out.sheets, copies, color: color ? 1 : 0, amount, quote_amount: amount, pay_method: '',
    });
    res.json({ job: jobView(await jobs.get(j.id)) });
  } catch (e) {
    if (e instanceof pdf.UserError) return res.status(400).json({ error: e.message });
    log('quote error', e);
    res.status(500).json({ error: 'Could not prepare the pages.' });
  }
});

// 3. Pay: refuse when the printer can't print right now, so nobody pays for nothing.
router.post('/api/jobs/:id/order', async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  if (!['quoted', 'awaiting_payment'].includes(j.state)) return res.status(409).json({ error: 'This order is not ready for payment.' });
  const p = await printers.get(j.printer_id);
  if (!printers.canPrint(p)) {
    return res.status(409).json({ error: 'The printer is not available right now (offline or out of paper). Please ask at the counter.' });
  }
  if (j.amount < 100) return res.status(400).json({ error: 'The minimum online payment is ₹1.' });

  // Test mode: no real payment, the customer just confirms.
  if (await testModeUntil()) {
    await jobs.set(j.id, { state: 'awaiting_payment', pay_method: 'test', order_id: `test_order_${j.id}` });
    return res.json({ test: true, fake: true, amount: j.amount });
  }
  if (!config.paymentsConfigured) return res.status(503).json({ error: 'Online payment is not set up yet.' });

  if (config.paymentMode === 'upi') {
    try {
      return res.json({ upi: await upi.startPayment(j) });
    } catch (e) {
      return res.status(503).json({ error: e.message });
    }
  }

  try {
    const order = await payments.createOrder(j);
    await jobs.set(j.id, { state: 'awaiting_payment', pay_method: 'razorpay', order_id: order.id });
    res.json({
      keyId: config.razorpay.keyId, orderId: order.id, amount: order.amount,
      name: config.shopName, description: `${j.print_pages} page${j.print_pages > 1 ? 's' : ''} × ${j.copies} · ${j.color ? 'Colour' : 'B&W'}`,
    });
  } catch (e) {
    log('order error', e.message);
    res.status(502).json({ error: 'Payment could not start. Please try again.' });
  }
});

// 4a. Checkout finished on the phone: verify the signature on the server before trusting it.
router.post('/api/jobs/:id/verify', express.json(), async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } = req.body || {};
  if (!orderId || orderId !== j.order_id || !payments.verifyCheckoutSignature(orderId, paymentId, sig)) {
    return res.status(400).json({ error: 'Payment could not be verified. If money was taken, it will be refunded.' });
  }
  try {
    // Double-check amount and status with Razorpay itself.
    const pay = await payments.getPayment(paymentId);
    if (pay.order_id !== j.order_id || pay.amount !== j.amount || !['captured', 'authorized'].includes(pay.status)) {
      return res.status(400).json({ error: 'Payment does not match this order.' });
    }
  } catch (e) {
    log('payment lookup failed, trusting signature', e.message);
  }
  await markPaid(j, paymentId);
  res.json({ job: jobView(await jobs.get(j.id)) });
});

// 4b. Test-only payment, when DEV_FAKE_PAYMENTS=1 and no Razorpay keys are set.
router.post('/api/jobs/:id/fake-pay', async (req, res) => {
  if (!(await testModeUntil())) return res.status(403).json({ error: 'Test mode is off. Please pay to print.' });
  const j = await findJob(req, res); if (!j) return;
  if (j.state !== 'awaiting_payment' || j.pay_method !== 'test') return res.status(409).json({ error: 'Not a test order. Go back and press Pay again.' });
  await markPaid(j, `test_${Date.now()}`);
  res.json({ job: jobView(await jobs.get(j.id)) });
});

// UPI orders can't be refunded automatically: the customer tells us where to send the money back.
router.post('/api/jobs/:id/refund-to', express.json(), async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  if (j.state !== 'refund_owed') return res.status(409).json({ error: 'No refund is due on this order.' });
  if (j.refund_vpa) return res.status(409).json({ error: 'Refund details were already sent.' });
  const vpa = String(req.body?.vpa || '').trim();
  if (!/^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/.test(vpa)) return res.status(400).json({ error: 'Enter a UPI ID like name@okhdfcbank.' });
  await jobs.set(j.id, { refund_vpa: vpa });
  log(`job ${j.id} refund requested to ${vpa}`);
  res.json({ job: jobView(await jobs.get(j.id)) });
});

// The print-ready PDF, so the customer can see exactly what will print before paying.
router.get('/api/jobs/:id/preview.pdf', async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  if (!['quoted', 'awaiting_payment'].includes(j.state)) return res.status(404).end();
  const file = await storage.get(j.id, 'print.pdf');
  if (!file) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type('application/pdf').send(file);
});

router.get('/api/jobs/:id', async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  res.json({ job: jobView(j) });
  // Customers waiting on this page also keep the cleanup running.
  if (j.state === 'paid') await maybeSweep();
});

// Razorpay webhook: a backup in case the customer's phone closes before /verify runs.
router.post('/api/razorpay/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  if (!payments.verifyWebhook(req.body, req.get('x-razorpay-signature'))) return res.status(400).end();
  let evt;
  try { evt = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).end(); }
  const pay = evt?.payload?.payment?.entity;
  if (pay && ['payment.captured', 'order.paid'].includes(evt.event)) {
    const j = await jobs.byOrder(pay.order_id);
    if (j && pay.amount === j.amount) await markPaid(j, pay.id);
  }
  res.status(200).end();
});

module.exports = router;
