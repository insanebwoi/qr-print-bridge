const config = require('./config');
const { jobs, upiEvents, meta } = require('./db');
const storage = require('./storage');
const payments = require('./payments');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const deleteFiles = (jobId) => storage.removeJob(jobId).catch((e) => log('delete files failed', jobId, e.message));

/**
 * Test mode: switched on from admin for a limited time. While on, customers can print
 * without paying (orders are marked as test and left out of earnings).
 * DEV_FAKE_PAYMENTS=1 with no payment set up also counts as test mode, for local testing.
 */
async function testModeUntil() {
  if (config.fakePayments && !config.paymentsConfigured) return Infinity;
  const v = Number(await meta.get('test_mode_until')) || 0;
  return v > Date.now() ? v : 0;
}
const setTestMode = (minutes) => meta.set('test_mode_until', minutes > 0 ? Date.now() + minutes * 60_000 : 0);

/** Called from payment verification, the webhook, UPI matching or fake payments. Safe to call twice. */
async function markPaid(job, paymentId, extra = {}) {
  const moved = await jobs.transition(job.id, ['awaiting_payment', 'expired', 'rejected'], 'paid', { ...extra, payment_id: paymentId, paid_at: Date.now() });
  if (!moved) return false;
  log(`job ${job.id} paid ₹${job.amount / 100} (${paymentId})`);
  // If the upload was already cleaned up while the customer was paying, there is nothing to print.
  if (!(await storage.get(job.id, 'print.pdf'))) {
    await failAndRefund(await jobs.get(job.id), 'File expired before payment finished');
  }
  return true;
}

// States a job can be refunded from. Moving out of them first means two callers can't refund twice.
const REFUNDABLE = ['paid', 'sent', 'printing', 'stuck', 'done', 'refund_failed'];

/** Marks a job failed and refunds it in full. Used whenever a paid job can't be printed. */
async function failAndRefund(job, reason) {
  if (!job) return;
  if (!(await jobs.transition(job.id, REFUNDABLE, 'failed', { message: reason }))) return;
  await deleteFiles(job.id);
  log(`job ${job.id} failed: ${reason}`);
  if (!job.payment_id || job.pay_method === 'free') return; // free kiosk: nothing to refund
  if (job.pay_method === 'upi') {
    // Money went straight to your UPI ID, so it is sent back by hand (admin → Refunds owed).
    await jobs.set(job.id, { state: 'refund_owed' });
    return;
  }
  if (job.payment_id.startsWith('fake_') || job.payment_id.startsWith('test_')) {
    await jobs.set(job.id, { state: 'refunded', refund_id: 'fake_refund' });
    return;
  }
  try {
    const r = await payments.refund(job.payment_id, job.amount, job.id);
    await jobs.set(job.id, { state: 'refunded', refund_id: r.id });
    log(`job ${job.id} refunded (${r.id})`);
  } catch (e) {
    await jobs.set(job.id, { state: 'refund_failed', message: `${reason} · refund failed: ${e.message}` });
    log(`job ${job.id} REFUND FAILED: ${e.message}`);
  }
}

/** Removes old files and refunds jobs that can no longer print. */
async function sweep() {
  // Unpaid uploads: the customer left. Delete the file, keep a short record.
  for (const j of await jobs.olderThan(['uploaded', 'quoted', 'awaiting_payment'], config.unpaidExpiryMs)) {
    if (await jobs.transition(j.id, ['uploaded', 'quoted', 'awaiting_payment'], 'expired')) await deleteFiles(j.id);
  }
  // Marked "not received" by the shop an hour ago: delete the file.
  for (const j of await jobs.olderThan(['rejected'], config.unpaidExpiryMs)) {
    if (await jobs.transition(j.id, ['rejected'], 'expired')) await deleteFiles(j.id);
  }
  // Paid, but the printer never collected it (offline, out of paper for too long).
  for (const j of await jobs.olderThan(['paid'], config.paidPickupTimeoutMs)) {
    await failAndRefund(j, 'Printer was not available');
  }
  // Handed to the bridge but no result. It may have printed, so a human decides.
  for (const j of await jobs.olderThan(['sent', 'printing'], config.stuckAfterMs)) {
    if (await jobs.transition(j.id, ['sent', 'printing'], 'stuck', { message: 'No result from the printer — check and refund from admin if needed' })) {
      await deleteFiles(j.id);
    }
  }
  await upiEvents.purgeOlderThan(30 * 24 * 3600_000);
}

/**
 * Runs the cleanup at most once a minute across all server instances.
 * There is no always-running process on Vercel, so the bridge phones' 30-second heartbeats
 * and customers' status checks trigger it instead of a timer.
 */
async function maybeSweep() {
  try {
    if (await meta.claim('last_sweep', 60_000)) await sweep();
  } catch (e) {
    log('sweep error', e.message);
  }
}

module.exports = { markPaid, failAndRefund, deleteFiles, sweep, maybeSweep, log, testModeUntil, setTestMode };
