const fs = require('fs');
const config = require('./config');
const { jobs, printers, upiEvents, jobDir } = require('./db');
const payments = require('./payments');

/** Bridges waiting in a long poll, per printer. Calling one hands it the next job. */
const waiters = new Map(); // printerId -> Set<fn>

function wake(printerId) {
  const set = waiters.get(printerId);
  if (!set) return;
  for (const fn of [...set]) fn();
}

function addWaiter(printerId, fn) {
  if (!waiters.has(printerId)) waiters.set(printerId, new Set());
  waiters.get(printerId).add(fn);
  return () => waiters.get(printerId)?.delete(fn);
}

function deleteFiles(jobId) {
  fs.rmSync(jobDir(jobId), { recursive: true, force: true });
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

/** Called from checkout verification, the webhook, or fake payments. Safe to call twice. */
function markPaid(job, paymentId) {
  const moved = jobs.transition(job.id, ['awaiting_payment', 'expired'], 'paid', { payment_id: paymentId, paid_at: Date.now() });
  if (moved) {
    log(`job ${job.id} paid ₹${job.amount / 100} (${paymentId})`);
    // If the upload had already been cleaned up while the customer was paying, there is nothing to print: refund.
    if (!fs.existsSync(`${jobDir(job.id)}/print.pdf`)) {
      failAndRefund(jobs.get(job.id), 'File expired before payment finished');
      return;
    }
    wake(job.printer_id);
  }
  return moved;
}

/** Marks a job failed and refunds it in full. Used whenever a paid job can't be printed. */
async function failAndRefund(job, reason) {
  if (!job) return;
  jobs.set(job.id, { state: 'failed', message: reason });
  deleteFiles(job.id);
  log(`job ${job.id} failed: ${reason}`);
  if (!job.payment_id) return;
  if (job.pay_method === 'upi') {
    // Money went straight to your UPI ID, so it has to be sent back by hand (admin → Refunds owed).
    jobs.set(job.id, { state: 'refund_owed' });
    return;
  }
  if (job.payment_id.startsWith('fake_')) {
    jobs.set(job.id, { state: 'refunded', refund_id: 'fake_refund' });
    return;
  }
  try {
    const r = await payments.refund(job.payment_id, job.amount, job.id);
    jobs.set(job.id, { state: 'refunded', refund_id: r.id });
    log(`job ${job.id} refunded (${r.id})`);
  } catch (e) {
    jobs.set(job.id, { state: 'refund_failed', message: `${reason} · refund failed: ${e.message}` });
    log(`job ${job.id} REFUND FAILED: ${e.message}`);
  }
}

/** Runs every minute: removes old files and refunds jobs that can no longer print. */
function sweep() {
  // Unpaid uploads: the customer left. Delete the file, keep a short record.
  for (const j of jobs.olderThan(['uploaded', 'quoted', 'awaiting_payment'], config.unpaidExpiryMs)) {
    jobs.set(j.id, { state: 'expired' });
    deleteFiles(j.id);
  }
  // Paid, but the printer never collected it (offline, out of paper for too long): refund.
  for (const j of jobs.olderThan(['paid'], config.paidPickupTimeoutMs)) {
    failAndRefund(j, 'Printer was not available');
  }
  upiEvents.purgeOlderThan(30 * 24 * 3600_000);
  // Handed to the bridge but no result. It may have printed, so a human decides.
  for (const j of jobs.olderThan(['sent', 'printing'], config.stuckAfterMs)) {
    jobs.set(j.id, { state: 'stuck', message: 'No result from the printer — check and refund from admin if needed' });
    deleteFiles(j.id);
  }
}

function startSweeper() {
  sweep();
  return setInterval(() => { try { sweep(); } catch (e) { log('sweep error', e); } }, 60_000);
}

module.exports = { wake, addWaiter, markPaid, failAndRefund, deleteFiles, startSweeper, sweep, log, printers };
