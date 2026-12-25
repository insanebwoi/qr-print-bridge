// Razorpay alongside direct UPI: the customer picks, the server verifies, the webhook backs it up,
// and a second payment for an order already paid is refunded. Razorpay's API is faked here.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrprint-rzp-'));
Object.assign(process.env, {
  DATA_DIR: dataDir, DEV_FAKE_PAYMENTS: '0', PAYMENT_MODE: '',
  UPI_ID: 'shop@okaxis', UPI_NAME: 'Test Shop', ADMIN_PASSWORD: 'secret', SHOP_NAME: 'Test Shop',
  RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 'keysecret', RAZORPAY_WEBHOOK_SECRET: 'hooksecret',
  CONTACT_EMAIL: 'help@example.com', CONTACT_PHONE: '+91 90000 00000', SHOP_ADDRESS: '1 Main Road, Kochi',
  TURSO_DATABASE_URL: '', BLOB_READ_WRITE_TOKEN: '',
});

// ── Fake Razorpay API ──
const rzp = { orders: {}, payments: {}, refunds: [] };
let seq = 0;
const realFetch = global.fetch;
global.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.startsWith('https://api.razorpay.com/v1')) return realFetch(url, init);
  const p = u.slice('https://api.razorpay.com/v1'.length);
  const body = init.body ? JSON.parse(init.body) : {};
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (init.method === 'POST' && p === '/orders') {
    const o = { id: `order_${++seq}`, amount: body.amount, currency: body.currency, receipt: body.receipt, notes: body.notes };
    rzp.orders[o.id] = o; return json(o);
  }
  let m;
  if ((m = p.match(/^\/payments\/([^/]+)$/))) return json(rzp.payments[decodeURIComponent(m[1])]);
  if ((m = p.match(/^\/payments\/([^/]+)\/refund$/))) { rzp.refunds.push({ payment: decodeURIComponent(m[1]), amount: body.amount }); return json({ id: `rfnd_${++seq}` }); }
  return new Response('{}', { status: 404 });
};
/** The customer pays a Razorpay order (what Checkout does on the phone). */
function pay(orderId) {
  const o = rzp.orders[orderId];
  const p = { id: `pay_${++seq}`, order_id: orderId, amount: o.amount, status: 'captured', notes: o.notes };
  rzp.payments[p.id] = p;
  const sig = crypto.createHmac('sha256', 'keysecret').update(`${orderId}|${p.id}`).digest('hex');
  return { razorpay_order_id: orderId, razorpay_payment_id: p.id, razorpay_signature: sig, payment: p };
}

const { PDFDocument } = require('pdf-lib');
const app = require('../src/server');
const config = require('../src/config');
const { printers, init } = require('../src/db');

let server, base, printer, key;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await init();
  ({ printer, key } = await printers.create({ name: 'Shop Printer', bwRate: 200, colorRate: 1000 }));
  await realFetch(`${base}/api/bridge/heartbeat`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'X-Printer-Id': printer.id, 'Content-Type': 'application/json' },
    body: JSON.stringify({ printerReachable: true, ready: true }),
  });
});
after(() => { server.close(); global.fetch = realFetch; fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = (p, body) => realFetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const state = async (id) => (await (await realFetch(`${base}/api/jobs/${id}`)).json()).job;

async function quoted(pages = 3) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([595, 842]);
  const fd = new FormData();
  fd.append('files', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 'a.pdf');
  const job = (await (await realFetch(`${base}/api/printers/${printer.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  await post(`/api/jobs/${job.id}/quote`, { pages: 'all', copies: 1 });
  return job.id;
}
async function order(id, method) {
  const r = await post(`/api/jobs/${id}/order`, method ? { method } : {});
  assert.equal(r.status, 200, await r.clone().text());
  return r.json();
}
function webhook(payment, secret = 'hooksecret') {
  const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: payment } } });
  return realFetch(`${base}/api/razorpay/webhook`, {
    method: 'POST', body: raw,
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': crypto.createHmac('sha256', secret).update(raw).digest('hex') },
  });
}

test('both UPI and Razorpay are offered when both are set up', async () => {
  assert.deepEqual(config.paymentMethods, ['upi', 'razorpay']);
  const cfg = await (await realFetch(`${base}/api/config`)).json();
  assert.equal(cfg.paymentMode, 'both');
  assert.deepEqual(cfg.paymentMethods, ['upi', 'razorpay']);
  // No choice sent: UPI, as before.
  const id = await quoted();
  assert.ok((await order(id)).upi);
});

test('Razorpay: order, checkout, server verifies, job is paid', async () => {
  const id = await quoted(3); // 3 × ₹2
  const o = await order(id, 'razorpay');
  assert.equal(o.keyId, 'rzp_test_abc');
  assert.equal(o.amount, 600);
  assert.equal(rzp.orders[o.orderId].notes.job_id, id);
  const { payment, ...resp } = pay(o.orderId);
  // A forged signature is refused.
  const bad = await post(`/api/jobs/${id}/verify`, { ...resp, razorpay_signature: 'x'.repeat(64) });
  assert.equal(bad.status, 400);
  const r = await post(`/api/jobs/${id}/verify`, resp);
  assert.equal(r.status, 200, await r.clone().text());
  const j = await state(id);
  assert.equal(j.state, 'paid');
  assert.equal(j.payMethod, 'razorpay');
  // The webhook for the same payment changes nothing and refunds nothing.
  assert.equal((await webhook(payment)).status, 200);
  assert.equal(rzp.refunds.length, 0);
});

test('switching from the UPI screen to Razorpay charges the plain price', async () => {
  await quoted(3); // another order waiting on UPI holds ₹6.00
  const id = await quoted(3);
  assert.equal((await order(id, 'upi')).upi.amountText, '6.01');
  const o = await order(id, 'razorpay');
  assert.equal(o.amount, 600);
  const { payment, ...resp } = pay(o.orderId);
  assert.equal((await post(`/api/jobs/${id}/verify`, resp)).status, 200);
  assert.equal((await state(id)).state, 'paid');
  assert.equal(payment.amount, 600);
});

test('webhook pays the order when the phone closed before verify', async () => {
  const id = await quoted(2);
  const o = await order(id, 'razorpay');
  const { payment } = pay(o.orderId);
  assert.equal((await webhook(payment, 'wrong')).status, 400);
  assert.equal((await state(id)).state, 'awaiting_payment');
  assert.equal((await webhook(payment)).status, 200);
  assert.equal((await state(id)).state, 'paid');
});

test('a Razorpay payment for an order already paid by UPI is refunded', async () => {
  const id = await quoted(4);
  const o = await order(id, 'razorpay');
  // Customer goes back to UPI and pays there; the owner confirms it in the bridge app.
  await order(id, 'upi');
  const conf = await realFetch(`${base}/api/bridge/jobs/${id}/confirm-payment`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'X-Printer-Id': printer.id },
  });
  assert.equal(conf.status, 200, await conf.clone().text());
  // Then the Razorpay payment also arrives.
  const { payment } = pay(o.orderId);
  await webhook(payment);
  assert.deepEqual(rzp.refunds.at(-1), { payment: payment.id, amount: 800 });
  const j = await state(id);
  assert.equal(j.state, 'paid');
  assert.equal(j.payMethod, 'upi');
});

test('terms, refund, privacy and contact pages show the shop details', async () => {
  for (const p of ['terms', 'refunds', 'privacy', 'contact']) {
    const r = await realFetch(`${base}/${p}`);
    assert.equal(r.status, 200, p);
    const html = await r.text();
    assert.match(html, /help@example\.com/, p);
    assert.match(html, /1 Main Road, Kochi/, p);
  }
  assert.match(await (await realFetch(`${base}/refunds`)).text(), /Razorpay/);
  const r = await realFetch(`${base}/refund-policy`, { redirect: 'manual' });
  assert.equal(r.status, 301);
});

test('admin shows which payment settings reached the server', async () => {
  const r = await realFetch(`${base}/admin`, { headers: { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64') } });
  const html = await r.text();
  assert.match(html, /Payment settings/);
  assert.match(html, /Direct UPI \+ Razorpay/);
  assert.match(html, /test key/);
  assert.doesNotMatch(html, /keysecret|hooksecret/); // never the secret values
});

test('home page shows the service, prices, payments, contact and every policy link', async () => {
  const html = await (await realFetch(`${base}/`)).text();
  assert.match(html, /Print from your phone/);
  assert.match(html, /₹2/); // the printer's B&W rate
  assert.match(html, /Razorpay/);
  assert.match(html, /help@example\.com/);
  for (const p of ['/terms', '/refunds', '/shipping', '/privacy', '/contact']) assert.ok(html.includes(`href="${p}"`), p);
  assert.equal((await realFetch(`${base}/shipping`)).status, 200);
  assert.match(await (await realFetch(`${base}/setup`)).text(), /setup/);
});
