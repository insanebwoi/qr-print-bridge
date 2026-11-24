// Direct UPI: order → customer pays → listener phone forwards the notification → print.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrprint-upi-'));
Object.assign(process.env, {
  DATA_DIR: dataDir, DEV_FAKE_PAYMENTS: '0', PAYMENT_MODE: 'upi',
  UPI_ID: 'shop@okaxis', UPI_NAME: 'Test Shop', ADMIN_PASSWORD: 'secret',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', TURSO_DATABASE_URL: '', BLOB_READ_WRITE_TOKEN: '',
});

const { PDFDocument } = require('pdf-lib');
const app = require('../src/server');
const { printers, jobs, init } = require('../src/db');
const upi = require('../src/upi');

let server, base, printer, key;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await init();
  ({ printer, key } = await printers.create({ name: 'UPI Printer', bwRate: 200, colorRate: 1000 }));
  await bridge('/api/bridge/heartbeat', { printerReachable: true, ready: true });
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

function bridge(p, body, k = key) {
  return fetch(base + p, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${k}`, 'X-Printer-Id': printer.id, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

let notifSeq = 0;
const notify = (title, text, pkg = 'com.google.android.apps.nbu.paisa.user', k = key) =>
  bridge('/api/bridge/upi-notification', { package: pkg, title, text, key: `n${++notifSeq}`, postTime: Date.now() + notifSeq }, k);

async function newOrder(pages = 3) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([595, 842]);
  const fd = new FormData();
  fd.append('files', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 'a.pdf');
  const job = (await (await fetch(`${base}/api/printers/${printer.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pages":"all","copies":1}' });
  const r = await fetch(`${base}/api/jobs/${job.id}/order`, { method: 'POST' });
  assert.equal(r.status, 200, await r.clone().text());
  return { id: job.id, upi: (await r.json()).upi };
}
const state = async (id) => (await (await fetch(`${base}/api/jobs/${id}`)).json()).job;

test('reads amounts and direction from UPI notification text', () => {
  const cases = [
    ['₹6.01 received from Rahul Kumar', true, 601],
    ['Rahul Kumar paid you ₹1,250.50', true, 125050],
    ['Rs. 60 credited to your account XX1234 by UPI', true, 6000],
    ['You paid ₹50 to Swiggy', false, 5000],
    ['₹120 sent to Anita', false, 12000],
    ['Payment request of ₹60.01 from Raj', false, 6001],
    ['Get ₹25 cashback on your next payment', false, 2500],
  ];
  for (const [text, incoming, amount] of cases) {
    const p = upi.parse(text);
    assert.equal(p.incoming, incoming, text);
    assert.equal(p.amount, amount, text);
  }
  assert.equal(upi.parse('Money received ₹6.00 · note QP7K2M9X print order').ref, 'QP7K2M9X');
});

test('order gives a UPI link, and waiting orders never share an amount', async () => {
  const a = await newOrder(3); // 3 × ₹2 = ₹6.00
  const b = await newOrder(3);
  assert.equal(a.upi.amountText, '6.00');
  assert.equal(b.upi.amountText, '6.01');
  assert.match(a.upi.link, /^upi:\/\/pay\?pa=shop%40okaxis&pn=Test%20Shop&am=6\.00&cu=INR&tn=QP[A-Z0-9]{6}/);
  assert.match(a.upi.qrSvg, /<svg/);
  // Asking again (e.g. page refresh) keeps the same amount and reference.
  const again = await (await fetch(`${base}/api/jobs/${a.id}/order`, { method: 'POST' })).json();
  assert.equal(again.upi.ref, a.upi.ref);
  assert.equal(again.upi.amount, a.upi.amount);
});

test('customers cannot mark an order paid themselves', async () => {
  const o = await newOrder(2);
  assert.equal((await fetch(`${base}/api/jobs/${o.id}/fake-pay`, { method: "POST" })).status, 403);
  const forged = await notify(`₹${o.upi.amountText} received`, 'from me', undefined, 'not-the-key');
  assert.equal(forged.status, 401);
  assert.equal((await state(o.id)).state, 'awaiting_payment');
});

test('wrong amount or outgoing payments do not pay the order', async () => {
  const o = await newOrder(4); // ₹8.00
  await notify('₹7.99 received from Raj', '');
  await notify(`You paid ₹${o.upi.amountText} to Raj`, '');
  await notify(`₹1.00 received from Raj`, `note ${o.upi.ref}`); // right reference, wrong amount
  assert.equal((await state(o.id)).state, 'awaiting_payment');
});

test('payment notification → paid → bridge prints it, and a repeat is ignored', async () => {
  const o = await newOrder(5); // ₹10.00
  const body = { package: 'com.phonepe.app', title: `₹${o.upi.amountText} received`, text: 'from Priya S', key: 'same', postTime: 12345 };
  const r1 = await (await bridge('/api/bridge/upi-notification', body)).json();
  assert.equal(r1.jobId, o.id);
  assert.equal((await state(o.id)).state, 'paid');
  const r2 = await (await bridge('/api/bridge/upi-notification', body)).json();
  assert.equal(r2.result, 'duplicate');

  // Drain jobs until this one is handed out.
  const handed = await (await bridge('/api/bridge/next')).json();
  assert.equal(handed.id, o.id);
  await bridge(`/api/bridge/jobs/${o.id}/status`, { state: 'done' });
  assert.equal((await state(o.id)).state, 'done');
});

test('reference in the notification picks the right order', async () => {
  const o = await newOrder(6);
  const r = await (await notify('Money received', `₹${o.upi.amountText} from Amit · ${o.upi.ref} print order`, 'com.google.android.apps.nbu.paisa.merchant')).json();
  assert.equal(r.jobId, o.id);
  assert.equal(r.result, 'matched by reference and amount');
  const h = await (await bridge('/api/bridge/next')).json();
  await bridge(`/api/bridge/jobs/${h.id}/status`, { state: 'done' });
});

test('failed print → refund owed → customer gives UPI ID → admin marks refunded', async () => {
  const o = await newOrder(7);
  await notify(`₹${o.upi.amountText} received`, 'from Neha');
  const h = await (await bridge('/api/bridge/next')).json();
  assert.equal(h.id, o.id);
  await bridge(`/api/bridge/jobs/${o.id}/status`, { state: 'failed', message: 'media-jam' });
  assert.equal((await state(o.id)).state, 'refund_owed');

  const bad = await fetch(`${base}/api/jobs/${o.id}/refund-to`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"vpa":"nope"}' });
  assert.equal(bad.status, 400);
  const ok = await fetch(`${base}/api/jobs/${o.id}/refund-to`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"vpa":"neha@okicici"}' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).job.refundRequested, true);

  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64') };
  const adminPage = await (await fetch(`${base}/admin`, { headers: auth })).text();
  assert.match(adminPage, /neha@okicici/);
  assert.match(adminPage, /Refunds owed/);
  const m = await fetch(`${base}/admin/jobs/${o.id}/refunded`, { method: 'POST', headers: auth, redirect: 'manual' });
  assert.equal(m.status, 302);
  assert.equal((await jobs.get(o.id)).state, 'refunded');
});

test('admin test mode: free printing while on, real payment again when off, not counted in earnings', async () => {
  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' };
  const setMode = (minutes) => fetch(`${base}/admin/test-mode`, { method: 'POST', headers: auth, body: `minutes=${minutes}`, redirect: 'manual' });

  assert.equal((await (await fetch(`${base}/api/config`)).json()).testMode, false);
  assert.equal((await setMode(15)).status, 302);
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.testMode, true);
  assert.ok(cfg.testModeUntil > Date.now() + 14 * 60_000);

  // Order now needs no payment.
  const d = await PDFDocument.create(); d.addPage([595, 842]);
  const fd = new FormData();
  fd.append('files', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 't.pdf');
  const job = (await (await fetch(`${base}/api/printers/${printer.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pages":"all","copies":1}' });
  const order = await (await fetch(`${base}/api/jobs/${job.id}/order`, { method: 'POST' })).json();
  assert.equal(order.test, true);
  assert.equal(order.upi, undefined);
  assert.equal((await fetch(`${base}/api/jobs/${job.id}/fake-pay`, { method: 'POST' })).status, 200);
  const handed = await (await bridge('/api/bridge/next')).json();
  assert.equal(handed.id, job.id);
  await bridge(`/api/bridge/jobs/${job.id}/status`, { state: 'done' });

  const adminHtml = await (await fetch(`${base}/admin`, { headers: auth })).text();
  assert.match(adminHtml, /TEST MODE IS ON/);
  assert.match(adminHtml, /class="tag">TEST/);
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const earnings = await jobs.earningsSince(start.getTime());
  const done = (await jobs.recent(100)).filter((j) => j.state === 'done' && j.pay_method !== 'test').length;
  assert.equal(earnings.count, done, 'test order not counted');

  // Off again: back to UPI, and free pay is refused.
  await setMode(0);
  assert.equal((await (await fetch(`${base}/api/config`)).json()).testMode, false);
  const job2 = (await (await fetch(`${base}/api/printers/${printer.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  await fetch(`${base}/api/jobs/${job2.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pages":"all","copies":1}' });
  const order2 = await (await fetch(`${base}/api/jobs/${job2.id}/order`, { method: 'POST' })).json();
  assert.ok(order2.upi);
  assert.equal((await fetch(`${base}/api/jobs/${job2.id}/fake-pay`, { method: 'POST' })).status, 403);
});

test('owner confirms by hand in the bridge app: pending → Payment received → prints; Not received can be undone', async () => {
  const o = await newOrder(2);
  // The phone sees the customer on the pay screen.
  const pending = (await (await bridge('/api/bridge/pending')).json()).pending;
  const p = pending.find((x) => x.id === o.id);
  assert.ok(p, 'order listed as pending');
  assert.equal(p.ref, o.upi.ref);
  assert.equal(p.amountText, o.upi.amountText);
  // Customers can't call it.
  assert.equal((await fetch(`${base}/api/jobs/${o.id}/fake-pay`, { method: 'POST' })).status, 403);
  assert.equal((await bridge(`/api/bridge/jobs/${o.id}/confirm-payment`, {}, 'wrong-key')).status, 401);

  const ok = await (await bridge(`/api/bridge/jobs/${o.id}/confirm-payment`, {})).json();
  assert.equal(ok.order.state, 'paid');
  assert.ok(!(await (await bridge('/api/bridge/pending')).json()).pending.some((x) => x.id === o.id));
  const again = await bridge(`/api/bridge/jobs/${o.id}/confirm-payment`, {});
  assert.equal(again.status, 409); // no double print
  const h = await (await bridge('/api/bridge/next')).json();
  assert.equal(h.id, o.id);
  await bridge(`/api/bridge/jobs/${o.id}/status`, { state: 'done' });

  // Not received → customer is told; a late payment can still be confirmed.
  const o2 = await newOrder(1);
  const no = await (await bridge(`/api/bridge/jobs/${o2.id}/reject-payment`, {})).json();
  assert.equal(no.order.state, 'rejected');
  assert.equal((await state(o2.id)).state, 'rejected');
  const late = await (await bridge(`/api/bridge/jobs/${o2.id}/confirm-payment`, {})).json();
  assert.equal(late.order.state, 'paid');
  const h2 = await (await bridge('/api/bridge/next')).json();
  assert.equal(h2.id, o2.id);
  await bridge(`/api/bridge/jobs/${o2.id}/status`, { state: 'done' });

  // All prints list, and the confirm shows in the admin log.
  const orders = (await (await bridge('/api/bridge/orders')).json()).orders;
  assert.ok(orders.find((x) => x.id === o.id && x.state === 'done'));
  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64') };
  assert.match(await (await fetch(`${base}/admin`, { headers: auth })).text(), /confirmed by hand/);
});

test('admin Payment check: buttons only / automatic only / both', async () => {
  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' };
  const setCheck = (v) => fetch(`${base}/admin/printers/${printer.id}`, { method: 'POST', headers: auth, redirect: 'manual',
    body: `name=UPI+Printer&location=&bw=2&color=10&idRate=0&photoRate=0&hasColor=1&enabled=1&free=0&paper=a4&payCheck=${v}` });
  const adminHtml = await (await fetch(`${base}/admin`, { headers: auth })).text();
  assert.match(adminHtml, /Payment check/);

  // Buttons only: the listener matches but does not print; the owner's button does.
  await setCheck('manual');
  assert.equal(printers.payCheck(await printers.get(printer.id)), 'manual');
  const a = await newOrder(3);
  const r = await (await notify(`₹${a.upi.amountText} received from Ravi`, '')).json();
  assert.match(r.result, /waits for "Payment received"/);
  assert.equal((await state(a.id)).state, 'awaiting_payment');
  assert.ok((await (await bridge('/api/bridge/pending')).json()).pending.some((x) => x.id === a.id));
  assert.equal((await (await bridge(`/api/bridge/jobs/${a.id}/confirm-payment`, {})).json()).order.state, 'paid');
  let h = await (await bridge('/api/bridge/next')).json();
  await bridge(`/api/bridge/jobs/${h.id}/status`, { state: 'done' });

  // Automatic only: no alerts, buttons refused, listener prints.
  await setCheck('auto');
  const b = await newOrder(3);
  const pend = await (await bridge('/api/bridge/pending')).json();
  assert.equal(pend.manualConfirm, false);
  assert.equal(pend.pending.length, 0);
  assert.equal((await (await bridge('/api/bridge/orders')).json()).manualConfirm, false);
  assert.equal((await bridge(`/api/bridge/jobs/${b.id}/confirm-payment`, {})).status, 403);
  await notify(`₹${b.upi.amountText} received from Ravi`, '');
  assert.equal((await state(b.id)).state, 'paid');
  h = await (await bridge('/api/bridge/next')).json();
  await bridge(`/api/bridge/jobs/${h.id}/status`, { state: 'done' });

  await setCheck('both');
  assert.equal(printers.payCheck(await printers.get(printer.id)), 'both');
});

test('a price change in admin reaches the customer, the posters, and an order already priced', async () => {
  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' };
  const save = (bw) => fetch(`${base}/admin/printers/${printer.id}`, { method: 'POST', headers: auth, redirect: 'manual',
    body: `name=UPI+Printer&location=&bw=${bw}&color=10&idRate=0&photoRate=0&hasColor=1&enabled=1&free=0&paper=a4&payCheck=both` });

  // Customer gets a price at ₹2/page…
  const d = await PDFDocument.create(); d.addPage([595, 842]); d.addPage([595, 842]);
  const fd = new FormData(); fd.append('files', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 'p.pdf');
  const job = (await (await fetch(`${base}/api/printers/${printer.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  const q = await (await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pages":"all","copies":1}' })).json();
  assert.equal(q.job.amount, 400);

  // …then the owner changes it to ₹5/page.
  const r = await save(5);
  assert.match(r.headers.get('location'), /prices=/);
  const page = await (await fetch(`${base}${r.headers.get('location')}`, { headers: auth })).text();
  assert.match(page, /Prices saved for/);
  assert.equal((await (await fetch(`${base}/api/printers/${printer.id}`)).json()).bwRate, 500);
  assert.match(await (await fetch(`${base}/admin/printers/${printer.id}/poster`, { headers: auth })).text(), /₹5 \/ page/);
  assert.equal((await bridge('/api/bridge/test-page.pdf')).status, 200);

  // Pay is stopped once to show the new total, then charges ₹10.
  const o1 = await fetch(`${base}/api/jobs/${job.id}/order`, { method: 'POST' });
  assert.equal(o1.status, 409);
  const b1 = await o1.json();
  assert.equal(b1.job.amount, 1000);
  assert.match(b1.error, /₹10/);
  const o2 = await (await fetch(`${base}/api/jobs/${job.id}/order`, { method: 'POST' })).json();
  assert.ok(o2.upi.amount >= 1000 && o2.upi.amount < 1100);

  // Saving without a price change doesn't show the notice.
  await save(2);
  const same = await save(2);
  assert.equal(same.headers.get('location'), '/admin');
  await bridge(`/api/bridge/jobs/${job.id}/reject-payment`, {});
});
