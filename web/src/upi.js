const crypto = require('crypto');
const QRCode = require('qrcode');
const config = require('./config');
const { jobs, upiEvents, printers } = require('./db');

/**
 * Direct UPI payments with no gateway.
 *
 * 1. Each order gets a short reference (QP7K2M9X) and an amount that is unique among
 *    orders waiting for payment: if ₹60.00 is already waiting, the next one is ₹60.01.
 * 2. The customer pays your UPI ID from any UPI app.
 * 3. A phone running Print Bridge with "Payment listener" on sees the "₹60.01 received"
 *    notification and forwards it, signed in with its bridge key.
 * 4. The server marks the order paid only if the AMOUNT matches exactly, plus the reference
 *    when the notification shows it.
 *
 * Unlike a public webhook, a customer cannot mark their own order paid: only a registered
 * bridge phone can report a notification, and Android tells us which app posted it.
 */

// Orders stay matchable this long after their pay window, for slow payers.
const MATCH_GRACE_MS = 20 * 60_000;
const REF_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L

function newRef() {
  let s = 'QP';
  for (const b of crypto.randomBytes(6)) s += REF_CHARS[b % REF_CHARS.length];
  return s;
}

const pending = () => jobs.awaitingUpi(MATCH_GRACE_MS);

/** Base price plus 0–99 paise so no two waiting orders have the same amount. */
async function uniqueAmount(base, exceptJobId) {
  const taken = new Set((await pending()).filter((j) => j.id !== exceptJobId).map((j) => j.amount));
  for (let paise = 0; paise < 100; paise++) {
    if (!taken.has(base + paise)) return base + paise;
  }
  return null;
}

/** Gives the job a free amount. Re-checks after saving, in case two customers asked at the same moment. */
async function claimAmount(j) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const amount = await uniqueAmount(j.quote_amount || j.amount, j.id);
    if (amount == null) break;
    await jobs.set(j.id, {
      state: 'awaiting_payment', pay_method: 'upi', amount,
      upi_ref: newRef(), pay_expires: Date.now() + config.upi.payWindowMs,
    });
    const clash = (await pending()).filter((x) => x.amount === amount && x.id !== j.id);
    // On a clash, the order with the smaller id keeps the amount; the other picks again.
    if (!clash.some((x) => x.id < j.id)) return jobs.get(j.id);
  }
  throw new Error('Too many people are paying right now. Please try again in a minute.');
}

const amountText = (paise) => (paise / 100).toFixed(2);

function payLink(job) {
  const q = new URLSearchParams({
    pa: config.upi.vpa,
    pn: config.upi.name,
    am: amountText(job.amount),
    cu: 'INR',
    tn: `${job.upi_ref} print order`,
  });
  return `upi://pay?${q.toString().replace(/\+/g, '%20')}`;
}

/** Starts (or resumes) UPI payment for a quoted job. */
async function startPayment(job) {
  let j = job;
  const open = j.state === 'awaiting_payment' && j.pay_method === 'upi';
  if (open && j.pay_expires <= Date.now() && j.pay_expires > Date.now() - MATCH_GRACE_MS) {
    // Same amount and reference as before, so a payment already made still matches.
    await jobs.set(j.id, { pay_expires: Date.now() + config.upi.payWindowMs });
    j = await jobs.get(j.id);
  } else if (!(open && j.pay_expires > Date.now())) {
    j = await claimAmount(j);
  }
  const link = payLink(j);
  return {
    link,
    qrSvg: await QRCode.toString(link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }),
    amount: j.amount,
    amountText: amountText(j.amount),
    ref: j.upi_ref,
    vpa: config.upi.vpa,
    name: config.upi.name,
    expiresAt: j.pay_expires,
  };
}

// ── Reading notifications ──

const INCOMING = /(received|credited|paid you|has paid you|sent you|added to your|money in|payment of .* from)/i;
const OUTGOING = /(debited|you paid|you sent|paid to|sent to|request|requested|failed|declined|pending|reminder|cashback|reward|offer|due|bill|recharge|autopay|refund)/i;

/** Pulls the rupee amount out of text like "₹1,250.50", "Rs. 60", "INR 60.01". */
function parseAmount(text) {
  const m = text.match(/(?:₹|\bRs\.?|\bINR)\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (!m) return null;
  const v = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : null;
}

function parse(text) {
  const ref = (text.toUpperCase().match(/\bQP[A-HJ-NP-Z2-9]{6}\b/) || [])[0] || null;
  const amount = parseAmount(text);
  const incoming = INCOMING.test(text) && !OUTGOING.test(text);
  return { ref, amount, incoming };
}

/**
 * Decide which order (if any) a forwarded notification pays for.
 * Returns { job, result } where job is set only when it is safe to mark it paid.
 */
async function match(text) {
  const { ref, amount, incoming } = parse(text);
  if (!incoming) return { amount, result: 'ignored: not a money-received notification' };
  if (amount == null) return { amount, result: 'ignored: no amount found' };
  const waiting = await pending();
  if (ref) {
    const j = waiting.find((x) => x.upi_ref === ref);
    if (!j) return { amount, result: `no waiting order with reference ${ref}` };
    if (j.amount !== amount) return { amount, result: `amount ₹${amountText(amount)} does not match order ₹${amountText(j.amount)}` };
    return { amount, job: j, result: 'matched by reference and amount' };
  }
  const same = waiting.filter((x) => x.amount === amount);
  if (same.length === 1) return { amount, job: same[0], result: 'matched by exact amount' };
  if (same.length > 1) return { amount, result: 'several orders have this amount — check by hand' };
  return { amount, result: `no waiting order for ₹${amountText(amount)}` };
}

/**
 * Called when a bridge phone forwards a notification.
 * `markPaid` is passed in to avoid a circular import with lifecycle.js.
 */
async function handleNotification(printerId, body, markPaid) {
  const pkg = String(body.package || '').slice(0, 100);
  const text = [body.title, body.text, body.bigText, body.subText]
    .filter(Boolean).map(String).join(' · ').replace(/\s+/g, ' ').slice(0, 600);
  const deviceKey = `${printerId}|${pkg}|${String(body.key || '').slice(0, 200)}|${Number(body.postTime) || 0}`;
  if (!pkg || !text) return { result: 'ignored: empty' };

  if (!(await upiEvents.add({ deviceKey, printerId, package: pkg, text, result: 'processing' }))) {
    return { result: 'duplicate' };
  }
  let { job, amount, result } = await match(text);
  // Admin → Payment check "Bridge app buttons only": the listener never prints by itself.
  if (job && printers.payCheck(await printers.get(job.printer_id)) === 'manual') {
    result = `${result}, but this printer waits for "Payment received" in the bridge app`;
    await upiEvents.setResult(deviceKey, job.id, result, amount);
    return { result };
  }
  if (job) await markPaid(job, `upi_${job.upi_ref}`);
  await upiEvents.setResult(deviceKey, job ? job.id : null, result, amount);
  return { result, jobId: job?.id };
}

module.exports = { startPayment, handleNotification, parse, match, newRef, uniqueAmount, amountText, MATCH_GRACE_MS };
