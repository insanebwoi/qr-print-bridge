const fs = require('fs');
const path = require('path');
const express = require('express');
const { printers, jobs, jobDir } = require('./db');
const { addWaiter, wake, markPaid, failAndRefund, deleteFiles, log } = require('./lifecycle');
const upi = require('./upi');

/** The API the Android bridge app calls. See ../API.md. */
const router = express.Router();

router.use('/api/bridge', (req, res, next) => {
  const id = req.get('x-printer-id') || '';
  const key = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const p = printers.checkKey(id, key);
  if (!p) return res.status(401).json({ error: 'Unknown printer ID or key' });
  req.printer = p;
  next();
});

function handOut(printerId, res) {
  const p = printers.get(printerId);
  // Hold jobs while the printer is disabled or reports a problem; the sweeper refunds them if it lasts too long.
  if (!p.enabled || !p.ready) return false;
  const j = jobs.nextPaid(printerId);
  if (!j) return false;
  // Once handed out it is never handed out again automatically, so nothing prints twice.
  if (!jobs.transition(j.id, ['paid'], 'sent')) return false;
  log(`job ${j.id} sent to ${printerId}`);
  res.json({
    id: j.id,
    fileUrl: `/api/bridge/jobs/${j.id}/file`,
    copies: j.copies,
    color: Boolean(j.color),
    name: `Order ${j.id}`,
  });
  return true;
}

router.get('/api/bridge/next', (req, res) => {
  const id = req.printer.id;
  if (handOut(id, res)) return;
  const waitMs = Math.min(Number(req.query.wait) || 0, 30) * 1000;
  if (!waitMs) return res.status(204).end();
  let done = false;
  const finish = () => {
    if (done) return;
    if (handOut(id, res)) { done = true; cleanup(); }
  };
  const cleanup = addWaiter(id, finish);
  const timer = setTimeout(() => {
    if (done) return;
    done = true; cleanup();
    if (!handOut(id, res)) res.status(204).end();
  }, waitMs);
  res.on('close', () => { done = true; cleanup(); clearTimeout(timer); });
});

function ownJob(req, res) {
  const j = jobs.get(String(req.params.id));
  if (!j || j.printer_id !== req.printer.id) { res.status(404).end(); return null; }
  return j;
}

router.get('/api/bridge/jobs/:id/file', (req, res) => {
  const j = ownJob(req, res); if (!j) return;
  const file = path.join(jobDir(j.id), 'print.pdf');
  if (!['sent', 'printing'].includes(j.state) || !fs.existsSync(file)) return res.status(404).end();
  res.type('application/pdf');
  fs.createReadStream(file).pipe(res);
});

router.post('/api/bridge/jobs/:id/status', express.json(), async (req, res) => {
  const j = ownJob(req, res); if (!j) return;
  const state = String(req.body?.state || '');
  const message = String(req.body?.message || '').slice(0, 300);
  if (state === 'printing') {
    jobs.transition(j.id, ['sent'], 'printing');
  } else if (state === 'done') {
    if (jobs.transition(j.id, ['sent', 'printing', 'stuck'], 'done', { message: '' })) {
      deleteFiles(j.id);
      log(`job ${j.id} printed`);
    }
  } else if (state === 'failed') {
    if (['sent', 'printing', 'stuck'].includes(j.state)) await failAndRefund(j, message || 'Printer error');
  } else {
    return res.status(400).json({ error: 'state must be printing, done or failed' });
  }
  res.status(204).end();
});

router.post('/api/bridge/heartbeat', express.json(), (req, res) => {
  printers.heartbeat(req.printer.id, req.body || {});
  // The printer may have just become ready again (paper refilled): hand out waiting jobs.
  wake(req.printer.id);
  res.status(204).end();
});

// A bridge phone with "Payment listener" on forwards UPI app notifications here.
// Only registered phones (bridge key) can call this, so customers can't fake a payment.
router.post('/api/bridge/upi-notification', express.json({ limit: '16kb' }), (req, res) => {
  const out = upi.handleNotification(req.printer.id, req.body || {}, markPaid);
  if (out.jobId) log(`UPI payment matched job ${out.jobId} (${out.result})`);
  res.json(out);
});

module.exports = router;
