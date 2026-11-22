const express = require('express');
const config = require('./config');
const { printers, jobs } = require('./db');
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
  return { id: j.id, fileUrl: `/api/bridge/jobs/${j.id}/file`, copies: j.copies, color: Boolean(j.color), name: `Order ${j.id}`, media };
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

// A bridge phone with "Payment listener" on forwards UPI app notifications here.
// Only registered phones (bridge key) can call this, so customers can't fake a payment.
router.post('/api/bridge/upi-notification', express.json({ limit: '16kb' }), wrap(async (req, res) => {
  const out = await upi.handleNotification(req.printer.id, req.body || {}, markPaid);
  if (out.jobId) log(`UPI payment matched job ${out.jobId} (${out.result})`);
  res.json(out);
}));

module.exports = router;
