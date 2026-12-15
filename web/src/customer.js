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
    free: Boolean(p.free),
    paperSizes: printers.sizes(p).filter((k) => pdf.PAPERS[k]).map((k) => ({ key: k, label: pdf.PAPERS[k].label, factor: pdf.PAPERS[k].factor })),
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
    paymentMethods: config.paymentMethods,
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
    res.json({ job: jobView(await jobFromFiles(p, req.files)) });
  } catch (e) {
    if (e instanceof pdf.UserError) return res.status(400).json({ error: e.message });
    log('upload error', e);
    res.status(500).json({ error: 'Could not read the file. Try a PDF or a photo.' });
  }
});

/** Combines files into one PDF and starts an order. Throws pdf.UserError for problems the customer can fix. */
async function jobFromFiles(p, files) {
  const doc = await pdf.combine(files);
  const pages = doc.getPageCount();
  if (pages > config.maxPagesPerOrder) throw new pdf.UserError(`Up to ${config.maxPagesPerOrder} pages per order. This has ${pages}.`);
  const names = files.map((f) => f.originalname).join(', ').slice(0, 300);
  const id = await jobs.create(p.id, names, pages);
  await storage.put(id, 'source.pdf', Buffer.from(await doc.save()));
  return jobs.get(id);
}

// ── Google Drive links ──
// The server downloads the file itself, so big PDFs work even where phone uploads are limited.
// Only Google's own download addresses are ever fetched.
const DRIVE_MAX_BYTES = 40 * 1024 * 1024;
function driveTarget(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !/^(drive|docs)\.google\.com$/.test(u.hostname)) return null;
  if (/\/folders\//.test(u.pathname)) return { error: 'That is a folder link. Open the file in Drive and share the link of the file itself.' };
  const doc = u.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([\w-]{10,})/);
  if (doc) {
    const [, kind, id] = doc;
    return {
      url: kind === 'presentation' ? `https://docs.google.com/presentation/d/${id}/export/pdf` : `https://docs.google.com/${kind}/d/${id}/export?format=pdf`,
      name: { document: 'Google Doc', spreadsheets: 'Google Sheet', presentation: 'Google Slides' }[kind] + '.pdf',
    };
  }
  const id = u.pathname.match(/\/file\/d\/([\w-]{10,})/)?.[1] || u.searchParams.get('id');
  if (!id || !/^[\w-]{10,}$/.test(id)) return null;
  return { url: `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, name: 'Drive file' };
}

async function fetchDrive(target) {
  const notShared = 'Could not open this Drive file. In Drive tap Share → General access → "Anyone with the link", then try again.';
  let res;
  try {
    res = await fetch(target.url, { redirect: 'follow', signal: AbortSignal.timeout(25_000) });
  } catch {
    throw new pdf.UserError('Google Drive did not answer. Please try again.');
  }
  if (!res.ok || /text\/html/i.test(res.headers.get('content-type') || '')) throw new pdf.UserError(notShared);
  if (Number(res.headers.get('content-length')) > DRIVE_MAX_BYTES) throw new pdf.UserError('This Drive file is larger than 40 MB.');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > DRIVE_MAX_BYTES) throw new pdf.UserError('This Drive file is larger than 40 MB.');
    chunks.push(chunk);
  }
  const cd = res.headers.get('content-disposition') || '';
  const star = cd.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  let name = target.name;
  try { name = star ? decodeURIComponent(star) : cd.match(/filename="([^"]+)"/i)?.[1] || name; } catch {}
  return { buffer: Buffer.concat(chunks), originalname: name.slice(0, 120) };
}

router.post('/api/printers/:id/jobs-from-link', rateLimit, express.json(), async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p || !p.enabled) return res.status(404).json({ error: 'This printer QR is not active.' });
  const target = driveTarget(req.body?.url);
  if (!target) return res.status(400).json({ error: 'Paste a Google Drive or Google Docs link (it starts with https://drive.google.com or https://docs.google.com).' });
  if (target.error) return res.status(400).json({ error: target.error });
  try {
    const file = await fetchDrive(target);
    res.json({ job: jobView(await jobFromFiles(p, [file])) });
  } catch (e) {
    if (e instanceof pdf.UserError) return res.status(400).json({ error: e.message });
    log('drive link error', e);
    res.status(500).json({ error: 'Could not read the file from Drive.' });
  }
});

// ── Install as an app + "Share to print" from WhatsApp, Files, Gallery (Android) ──
router.get('/p/:id/manifest.webmanifest', async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p || !p.enabled) return res.status(404).end();
  const base = `/p/${encodeURIComponent(p.id)}`;
  res.type('application/manifest+json').send(JSON.stringify({
    id: base, name: `${config.shopName} · ${p.name}`, short_name: 'Print',
    description: 'Send a file to the printer and collect it.',
    start_url: base, scope: base, display: 'standalone',
    background_color: '#f1f5f9', theme_color: '#0f172a',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
    share_target: {
      action: `${base}/share`, method: 'POST', enctype: 'multipart/form-data',
      params: { title: 'title', text: 'text', url: 'url', files: [{ name: 'files', accept: ['application/pdf', 'image/*', '.pdf', '.jpg', '.jpeg', '.png'] }] },
    },
  }));
});

// Normally the page's service worker takes shared files. If it isn't running yet, the server takes them.
router.post('/p/:id/share', rateLimit, (req, res, next) => {
  upload.array('files', 10)(req, res, (err) => (err ? res.redirect(303, `/p/${encodeURIComponent(req.params.id)}?share=failed`) : next()));
}, async (req, res) => {
  const back = `/p/${encodeURIComponent(req.params.id)}`;
  const p = await printers.get(String(req.params.id));
  if (!p || !p.enabled) return res.redirect(303, back);
  try {
    if (req.files?.length) return res.redirect(303, `${back}?job=${(await jobFromFiles(p, req.files)).id}`);
    const target = driveTarget(String(`${req.body?.url || ''} ${req.body?.text || ''}`).match(/https:\/\/\S+/)?.[0]);
    if (target && !target.error) return res.redirect(303, `${back}?job=${(await jobFromFiles(p, [await fetchDrive(target)])).id}`);
  } catch (e) {
    if (!(e instanceof pdf.UserError)) log('share error', e);
  }
  res.redirect(303, `${back}?share=failed`);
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
  const sizes = printers.sizes(p);
  const paper = req.body.paper || sizes[0] || 'a4';
  if (!sizes.includes(paper) || !pdf.PAPERS[paper]) return res.status(400).json({ error: 'This paper size is not available on this printer.' });
  // Only the options that matter for this print type are kept.
  const options = {
    small: { perSheet: Number(req.body.perSheet) || 4 },
    idcard: { cardsPerSheet: Number(req.body.cardsPerSheet) || 1, turns: req.body.turns, sides: pdf.CARD_SIDES.includes(req.body.sides) ? req.body.sides : 'both' },
    photo: { photoSize: req.body.photoSize === 'stamp' ? 'stamp' : 'passport', photoCount: Number(req.body.photoCount) || 8, turns: req.body.turns },
    document: {
      fit: pdf.FITS.includes(req.body.fit) ? req.body.fit : 'fit',
      orient: pdf.ORIENTS.includes(req.body.orient) ? req.body.orient : 'auto',
    },
  }[mode];
  options.paper = paper;
  const crops = pdf.cleanCrops(req.body.crops);
  if (Object.keys(crops).length) options.crops = crops;
  try {
    const source = await storage.get(j.id, 'source.pdf');
    if (!source) return res.status(410).json({ error: 'This upload has expired. Please upload again.' });
    const out = await pdf.layout(source, j.source_pages, { mode, pages: req.body.pages, ...options });
    await storage.put(j.id, 'print.pdf', out.bytes);
    const amount = p.free ? 0 : out.sheets * copies * printers.rate(p, mode, color) * out.paper.factor;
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
router.post('/api/jobs/:id/order', express.json({ limit: '4kb' }), async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  if (!['quoted', 'awaiting_payment'].includes(j.state)) return res.status(409).json({ error: 'This order is not ready for payment.' });
  const p = await printers.get(j.printer_id);
  if (!printers.canPrint(p)) {
    return res.status(409).json({ error: 'The printer is not available right now (offline or out of paper). Please ask at the counter.' });
  }
  // Free kiosk printer: no payment at all.
  if (p.free) {
    await jobs.set(j.id, { state: 'awaiting_payment', pay_method: 'free', order_id: `free_${j.id}`, amount: 0 });
    await markPaid(await jobs.get(j.id), `free_${Date.now()}`);
    return res.json({ free: true, job: jobView(await jobs.get(j.id)) });
  }
  // Prices may have changed in admin since this price was shown: always charge today's price.
  if (j.state === 'quoted') {
    const opts = JSON.parse(j.options_json || '{}');
    const factor = (pdf.PAPERS[opts.paper] || pdf.PAPERS.a4).factor;
    const now = j.print_pages * j.copies * printers.rate(p, j.mode || 'document', Boolean(j.color)) * factor;
    if (now !== j.quote_amount) {
      await jobs.set(j.id, { amount: now, quote_amount: now });
      return res.status(409).json({ error: `Prices were just updated. The new total is ₹${rupees(now)} — please check and tap Pay again.`, priceChanged: true, job: jobView(await jobs.get(j.id)) });
    }
  }
  if (j.amount < 100) return res.status(400).json({ error: 'The minimum online payment is ₹1.' });

  // Test mode: no real payment, the customer just confirms.
  if (await testModeUntil()) {
    await jobs.set(j.id, { state: 'awaiting_payment', pay_method: 'test', order_id: `test_order_${j.id}` });
    return res.json({ test: true, fake: true, amount: j.amount });
  }
  if (!config.paymentsConfigured) return res.status(503).json({ error: 'Online payment is not set up yet.' });

  // The customer picks UPI or Razorpay when both are on. Reopening the page resumes the method already started.
  const methods = config.paymentMethods;
  const asked = String(req.body?.method || '');
  const method = methods.includes(asked) ? asked
    : (j.state === 'awaiting_payment' && methods.includes(j.pay_method) ? j.pay_method : methods[0]);

  if (method === 'upi') {
    try {
      return res.json({ upi: await upi.startPayment(j), methods });
    } catch (e) {
      return res.status(503).json({ error: e.message });
    }
  }

  try {
    // Coming from the UPI screen: drop the few extra paise that made the UPI amount unique.
    const amount = j.quote_amount || j.amount;
    const order = await payments.createOrder({ ...j, amount });
    await jobs.set(j.id, { state: 'awaiting_payment', pay_method: 'razorpay', order_id: order.id, amount, pay_expires: 0 });
    res.json({
      keyId: config.razorpay.keyId, orderId: order.id, amount: order.amount, methods,
      name: config.shopName, description: `${j.print_pages} page${j.print_pages > 1 ? 's' : ''} × ${j.copies} · ${j.color ? 'Colour' : 'B&W'}`,
    });
  } catch (e) {
    log('order error', e.message);
    res.status(502).json({ error: 'Payment could not start. Please try again.' });
  }
});

/**
 * Settles a Razorpay payment the server has checked. If the order was already paid another way
 * (say the customer switched to UPI and paid there too), the Razorpay money goes straight back.
 */
async function settleRazorpay(j, pay) {
  // The customer may have switched to the UPI screen after opening Razorpay: record it as a Razorpay payment.
  if (await markPaid(j, pay.id, { pay_method: 'razorpay', amount: pay.amount, upi_ref: null, pay_expires: 0 })) return true;
  const now = await jobs.get(j.id);
  if (now && now.payment_id === pay.id) return true; // already counted (verify + webhook both ran)
  log(`job ${j.id}: extra Razorpay payment ${pay.id}, refunding`);
  try { await payments.refund(pay.id, pay.amount, j.id); } catch (e) { log(`job ${j.id} REFUND of extra payment ${pay.id} FAILED: ${e.message}`); }
  return false;
}

// 4a. Checkout finished on the phone: verify the signature on the server before trusting it.
router.post('/api/jobs/:id/verify', express.json(), async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } = req.body || {};
  if (!orderId || orderId !== j.order_id || !payments.verifyCheckoutSignature(orderId, paymentId, sig)) {
    return res.status(400).json({ error: 'Payment could not be verified. If money was taken, it will be refunded.' });
  }
  let pay = { id: paymentId, amount: j.quote_amount || j.amount };
  try {
    // Double-check amount and status with Razorpay itself.
    pay = await payments.getPayment(paymentId);
    if (pay.order_id !== j.order_id || pay.amount !== (j.quote_amount || j.amount) || !['captured', 'authorized'].includes(pay.status)) {
      return res.status(400).json({ error: 'Payment does not match this order.' });
    }
  } catch (e) {
    log('payment lookup failed, trusting signature', e.message);
  }
  await settleRazorpay(j, pay);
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

// The uploaded pages before layout, for the Adjust & crop screen.
router.get('/api/jobs/:id/source.pdf', async (req, res) => {
  const j = await findJob(req, res); if (!j) return;
  if (!['uploaded', 'quoted', 'awaiting_payment'].includes(j.state)) return res.status(404).end();
  const file = await storage.get(j.id, 'source.pdf');
  if (!file) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=600').type('application/pdf').send(file);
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
    const j = (pay.order_id && await jobs.byOrder(pay.order_id)) || (pay.notes?.job_id && await jobs.get(String(pay.notes.job_id)));
    if (j && pay.amount === (j.quote_amount || j.amount)) await settleRazorpay(j, pay);
    else if (!j) log(`webhook: Razorpay payment ${pay.id} matches no order`);
  }
  res.status(200).end();
});

module.exports = router;
