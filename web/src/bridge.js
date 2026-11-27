const express = require('express');
const config = require('./config');
const { printers, jobs, upiEvents } = require('./db');
const storage = require('./storage');
const { markPaid, failAndRefund, deleteFiles, maybeSweep, log } = require('./lifecycle');
const upi = require('./upi');
const { posterPdf } = require('./poster');
const { PAPERS } = require('./pdf');

/** The API the Android bridge app calls. See ../API.md. */
const router = express.Router();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.use('/api/bridge', wrap(async (req, res, next) => {
  const id = req.get('x-printer-id') || '';
  const key = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const p = await printers.checkKey(id, key);
  if (!p) return res.status(401).json({ error: 'Unknown printer ID or key' });
  req.printer = p;
  next();
}));

/** Hands out the oldest paid job, or null. */
async function takeJob(printerId) {
  const p = await printers.get(printerId);
  // Hold jobs while the printer is disabled or reports a problem; the cleanup refunds them if it lasts too long.
  if (!p.enabled || !p.ready) return null;
  const j = await jobs.nextPaid(printerId);
  if (!j) return null;
  // Once handed out it is never handed out again automatically, so nothing prints twice.
  if (!(await jobs.transition(j.id, ['paid'], 'sent'))) return null;
  log(`job ${j.id} sent to ${printerId}`);
  let paper = 'a4';
  try { paper = JSON.parse(j.options_json || '{}').paper || 'a4'; } catch {}
  const media = (PAPERS[paper] || PAPERS.a4).media;
  // order: amount, reference and what it is, for the app's live order tracker and pop-up.
  return { id: j.id, fileUrl: `/api/bridge/jobs/${j.id}/file`, copies: j.copies, color: Boolean(j.color), name: `Order ${j.id}`, media, order: orderView(j) };
}

// Test page: this printer's QR poster, so a good test print is also the poster to stick up.
router.get('/api/bridge/test-page.pdf', wrap(async (req, res) => {
  const p = await printers.get(req.printer.id);
  const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  const pdf = await posterPdf(p, { testInfo: `Test print OK  ·  ${p.id}  ·  ${when}` });
  log(`test page for ${p.id}`);
  res.set('Cache-Control', 'no-store').type('application/pdf').send(pdf);
}));

// Waits a few seconds for a paid job by checking the database, so it works across server instances.
router.get('/api/bridge/next', wrap(async (req, res) => {
  const id = req.printer.id;
  const waitMs = Math.min(Number(req.query.wait) || 0, config.longPollSec) * 1000;
  const until = Date.now() + waitMs;
  let closed = false;
  req.on('close', () => { closed = true; });
  for (;;) {
    const job = await takeJob(id);
    if (job) return res.json(job);
    if (closed || Date.now() + 1200 > until) return res.status(204).end();
    await sleep(1200);
  }
}));

async function ownJob(req, res) {
  const j = await jobs.get(String(req.params.id));
  if (!j || j.printer_id !== req.printer.id) { res.status(404).end(); return null; }
  return j;
}

router.get('/api/bridge/jobs/:id/file', wrap(async (req, res) => {
  const j = await ownJob(req, res); if (!j) return;
  if (!['sent', 'printing'].includes(j.state)) return res.status(404).end();
  const pdf = await storage.get(j.id, 'print.pdf');
  if (!pdf) return res.status(404).end();
  res.type('application/pdf').send(pdf);
}));

router.post('/api/bridge/jobs/:id/status', express.json(), wrap(async (req, res) => {
  const j = await ownJob(req, res); if (!j) return;
  const state = String(req.body?.state || '');
  const message = String(req.body?.message || '').slice(0, 300);
  if (state === 'printing') {
    await jobs.transition(j.id, ['sent'], 'printing');
  } else if (state === 'done') {
    if (await jobs.transition(j.id, ['sent', 'printing', 'stuck'], 'done', { message: '' })) {
      await deleteFiles(j.id);
      log(`job ${j.id} printed`);
    }
  } else if (state === 'failed') {
    if (['sent', 'printing', 'stuck'].includes(j.state)) await failAndRefund(j, message || 'Printer error');
  } else {
    return res.status(400).json({ error: 'state must be printing, done or failed' });
  }
  res.status(204).end();
}));

router.post('/api/bridge/heartbeat', express.json(), wrap(async (req, res) => {
  await printers.heartbeat(req.printer.id, req.body || {});
  await maybeSweep();
  res.status(204).end();
}));

// ── For the bridge app: order list, payment alerts, and confirming a payment by hand ──
const rupeeText = (p) => (p / 100).toFixed(2);
function orderView(j) {
  return {
    id: j.id, state: j.state, amount: j.amount, amountText: rupeeText(j.amount), ref: j.upi_ref || '',
    payMethod: j.pay_method, sheets: j.print_pages, copies: j.copies, color: Boolean(j.color),
    mode: j.mode || 'document', fileNames: j.file_names, message: j.message,
    createdAt: j.created_at, paidAt: j.paid_at, payExpires: j.pay_expires || 0,
  };
}

// Recent orders of this printer, newest first (customers who only uploaded are left out).
const manualOn = (p) => printers.payCheck(p) !== 'auto'; // admin → Payment check

router.get('/api/bridge/orders', wrap(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 60));
  res.json({ manualConfirm: manualOn(req.printer), orders: (await jobs.forPrinter(req.printer.id, limit)).map(orderView) });
}));

// Customers looking at the UPI screen right now: the phone shows a notification for each.
router.get('/api/bridge/pending', wrap(async (req, res) => {
  if (!manualOn(req.printer)) return res.json({ manualConfirm: false, pending: [] });
  res.json({ manualConfirm: true, pending: (await jobs.awaitingUpiFor(req.printer.id, upi.MATCH_GRACE_MS)).map(orderView) });
}));

// The owner saw the money in their UPI app and tapped "Payment received".
router.post('/api/bridge/jobs/:id/confirm-payment', wrap(async (req, res) => {
  const j = await ownJob(req, res); if (!j) return;
  if (!manualOn(req.printer)) return res.status(403).json({ error: 'Confirming payments in the app is switched off in admin (Payment check).' });
  if (j.pay_method !== 'upi' || !['awaiting_payment', 'expired', 'rejected'].includes(j.state)) {
    return res.status(409).json({ error: `Order is ${j.state.replace('_', ' ')}`, order: orderView(j) });
  }
  const moved = await markPaid(j, `manual_${Date.now()}`);
  await upiEvents.add({ deviceKey: `manual:${j.id}`, printerId: j.printer_id, package: 'owner', text: `Payment ₹${rupeeText(j.amount)} confirmed by hand in the bridge app (${j.upi_ref || j.id})`, amount: j.amount, jobId: j.id, result: 'confirmed by owner' });
  log(`job ${j.id} payment confirmed by owner on ${req.printer.id}`);
  res.json({ ok: moved, order: orderView(await jobs.get(j.id)) });
}));

// "Not received": stop waiting; the customer sees that the shop did not get the money.
// The file is kept for an hour, so a mistaken tap can still be undone with "Payment received".
router.post('/api/bridge/jobs/:id/reject-payment', wrap(async (req, res) => {
  const j = await ownJob(req, res); if (!j) return;
  const moved = await jobs.transition(j.id, ['awaiting_payment'], 'rejected', { message: 'Payment not received by the shop', pay_expires: 0 });
  if (moved) log(`job ${j.id} payment marked not received by owner`);
  res.json({ ok: moved, order: orderView(await jobs.get(j.id)) });
}));

// A bridge phone with "Payment listener" on forwards UPI app notifications here.
// Only registered phones (bridge key) can call this, so customers can't fake a payment.
router.post('/api/bridge/upi-notification', express.json({ limit: '16kb' }), wrap(async (req, res) => {
  const out = await upi.handleNotification(req.printer.id, req.body || {}, markPaid);
  if (out.jobId) log(`UPI payment matched job ${out.jobId} (${out.result})`);
  res.json(out);
}));

module.exports = router;
