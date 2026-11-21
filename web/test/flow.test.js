// End-to-end test: a customer uploads, picks options, pays (test mode) and a fake bridge prints it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrprint-test-'));
process.env.DATA_DIR = dataDir;
process.env.DEV_FAKE_PAYMENTS = '1';
// Set everything a local .env might set, so the tests never depend on it.
process.env.PAYMENT_MODE = 'razorpay';
process.env.UPI_ID = '';
process.env.TURSO_DATABASE_URL = '';
process.env.BLOB_READ_WRITE_TOKEN = '';
process.env.RAZORPAY_KEY_ID = '';
process.env.RAZORPAY_KEY_SECRET = '';
process.env.ADMIN_PASSWORD = 'secret';
process.env.DEFAULT_BW_RATE = '2';

const { PDFDocument } = require('pdf-lib');
const app = require('../src/server');
const { printers, jobs, rawRun, init } = require('../src/db');
const { parsePages } = require('../src/pdf');
const { sweep } = require('../src/lifecycle');

let server, base, printer, key;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await init();
  ({ printer, key } = await printers.create({ name: 'Test Printer', bwRate: 200, colorRate: 1000 }));
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const bridgeHeaders = () => ({ Authorization: `Bearer ${key}`, 'X-Printer-Id': printer.id, 'Content-Type': 'application/json' });
const heartbeat = (ready) => fetch(`${base}/api/bridge/heartbeat`, {
  method: 'POST', headers: bridgeHeaders(), body: JSON.stringify({ printerReachable: true, ready, reasons: ready ? [] : ['media-empty-error'] }),
});

async function makePdf(pages) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([595, 842]);
  return Buffer.from(await d.save());
}
// 1×1 white PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');

async function upload() {
  const fd = new FormData();
  fd.append('files', new Blob([await makePdf(4)], { type: 'application/pdf' }), 'notes.pdf');
  fd.append('files', new Blob([PNG], { type: 'image/png' }), 'photo.png');
  const r = await fetch(`${base}/api/printers/${printer.id}/jobs`, { method: 'POST', body: fd });
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()).job;
}

async function quoteAndPay(jobId, body) {
  const q = await fetch(`${base}/api/jobs/${jobId}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(q.status, 200, await q.clone().text());
  const o = await fetch(`${base}/api/jobs/${jobId}/order`, { method: 'POST' });
  assert.equal(o.status, 200, await o.clone().text());
  assert.equal((await o.json()).fake, true);
  const p = await fetch(`${base}/api/jobs/${jobId}/fake-pay`, { method: 'POST' });
  assert.equal(p.status, 200);
  return (await q.json()).job;
}

test('page ranges', () => {
  assert.deepEqual(parsePages('all', 3), [0, 1, 2]);
  assert.deepEqual(parsePages('3-1, 5', 5), [0, 1, 2, 4]);
  assert.throws(() => parsePages('6', 5));
  assert.throws(() => parsePages('a-b', 5));
});

test('bridge rejects a wrong key', async () => {
  const r = await fetch(`${base}/api/bridge/next`, { headers: { Authorization: 'Bearer nope', 'X-Printer-Id': printer.id } });
  assert.equal(r.status, 401);
});

test('payment is refused while the printer is offline', async () => {
  const job = await upload();
  await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pages":"all","copies":1}' });
  const o = await fetch(`${base}/api/jobs/${job.id}/order`, { method: 'POST' });
  assert.equal(o.status, 409);
});

test('full flow: upload → options → pay → bridge prints → done', async () => {
  await heartbeat(true);
  const job = await upload();
  assert.equal(job.sourcePages, 5); // 4 PDF pages + 1 photo

  // The bridge is already waiting in a long poll when the customer pays.
  const nextP = fetch(`${base}/api/bridge/next?wait=10`, { headers: bridgeHeaders() });
  await new Promise((r) => setTimeout(r, 200));
  const quoted = await quoteAndPay(job.id, { pages: '1-2, 5', copies: 3, color: false });
  assert.equal(quoted.printPages, 3);
  assert.equal(quoted.amount, 3 * 3 * 200); // 3 pages × 3 copies × ₹2

  const next = await nextP;
  assert.equal(next.status, 200);
  const handed = await next.json();
  assert.equal(handed.id, job.id);
  assert.equal(handed.copies, 3);

  // The print-ready file has only the chosen pages.
  const file = await fetch(base + handed.fileUrl, { headers: bridgeHeaders() });
  assert.equal(file.status, 200);
  const doc = await PDFDocument.load(Buffer.from(await file.arrayBuffer()));
  assert.equal(doc.getPageCount(), 3);

  // It is never handed out twice.
  const again = await fetch(`${base}/api/bridge/next`, { headers: bridgeHeaders() });
  assert.equal(again.status, 204);

  for (const state of ['printing', 'done']) {
    const s = await fetch(`${base}/api/bridge/jobs/${job.id}/status`, { method: 'POST', headers: bridgeHeaders(), body: JSON.stringify({ state }) });
    assert.equal(s.status, 204);
  }
  const final = await (await fetch(`${base}/api/jobs/${job.id}`)).json();
  assert.equal(final.job.state, 'done');
  assert.equal(fs.existsSync(path.join(dataDir, 'jobs', job.id)), false, 'files deleted after printing');
});

test('printer failure refunds the customer', async () => {
  await heartbeat(true);
  const job = await upload();
  await quoteAndPay(job.id, { pages: 'all', copies: 1, color: true });
  const handed = await (await fetch(`${base}/api/bridge/next`, { headers: bridgeHeaders() })).json();
  await fetch(`${base}/api/bridge/jobs/${handed.id}/status`, {
    method: 'POST', headers: bridgeHeaders(), body: JSON.stringify({ state: 'failed', message: 'Printer not ready: media-jam' }),
  });
  const final = await (await fetch(`${base}/api/jobs/${job.id}`)).json();
  assert.equal(final.job.state, 'refunded');
  assert.match(final.job.message, /media-jam/);
});

test('paid jobs wait while the printer is out of paper, then print when it is refilled', async () => {
  await heartbeat(true);
  const job = await upload();
  await quoteAndPay(job.id, { pages: '1', copies: 1 });
  await heartbeat(false); // paper ran out after payment
  assert.equal((await fetch(`${base}/api/bridge/next`, { headers: bridgeHeaders() })).status, 204);
  await heartbeat(true);
  const r = await fetch(`${base}/api/bridge/next`, { headers: bridgeHeaders() });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).id, job.id);
  await fetch(`${base}/api/bridge/jobs/${job.id}/status`, { method: 'POST', headers: bridgeHeaders(), body: '{"state":"done"}' });
});

test('paid job never picked up is refunded by the sweeper', async () => {
  await heartbeat(true);
  const job = await upload();
  await quoteAndPay(job.id, { pages: '1', copies: 1 });
  await rawRun('UPDATE jobs SET updated_at = ? WHERE id = ?', [Date.now() - 21 * 60_000, job.id]);
  await sweep();
  assert.equal((await jobs.get(job.id)).state, 'refunded');
});

test('admin page needs the password, and shows the poster', async () => {
  assert.equal((await fetch(`${base}/admin`)).status, 401);
  const auth = { Authorization: 'Basic ' + Buffer.from('admin:secret').toString('base64') };
  const page = await fetch(`${base}/admin`, { headers: auth });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Test Printer/);
  const poster = await fetch(`${base}/admin/printers/${printer.id}/poster`, { headers: auth });
  assert.match(await poster.text(), /<svg/);
  const qr = await fetch(`${base}/admin/printers/${printer.id}/qr.png`, { headers: auth });
  assert.equal(qr.headers.get('content-type'), 'image/png');
});

test('rejects files that are not PDF or images', async () => {
  const fd = new FormData();
  fd.append('files', new Blob(['hello'], { type: 'application/pdf' }), 'fake.pdf');
  const r = await fetch(`${base}/api/printers/${printer.id}/jobs`, { method: 'POST', body: fd });
  assert.equal(r.status, 400);
});

test('print types: small print, ID card and passport photos are laid out and priced per sheet', async () => {
  await heartbeat(true);
  const { printer: p2 } = await printers.create({ name: 'Types', bwRate: 200, colorRate: 1000, idRate: 2000, photoRate: 3000 });
  await printers.heartbeat(p2.id, { printerReachable: true, ready: true });
  const fd = new FormData();
  fd.append('files', new Blob([await makePdf(5)], { type: 'application/pdf' }), 'notes.pdf');
  const job = (await (await fetch(`${base}/api/printers/${p2.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  const quote = async (body) => {
    const r = await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()).job;
  };
  let j = await quote({ mode: 'small', pages: 'all', perSheet: 4, copies: 2 });
  assert.equal(j.sheets, 2);                 // 5 pages, 4 per sheet
  assert.equal(j.amount, 2 * 2 * 200);       // 2 sheets × 2 copies × ₹2
  j = await quote({ mode: 'idcard', pages: '1-2', cardsPerSheet: 2, copies: 1, color: true, turns: [0, 90] });
  assert.equal(j.sheets, 1);
  assert.equal(j.amount, 2000);              // ID-card price per sheet
  j = await quote({ mode: 'photo', pages: '3', photoSize: 'passport', photoCount: 8, copies: 3, color: true });
  assert.equal(j.amount, 3 * 3000);
  assert.equal(j.options.photoCount, 8);
  const tooMany = await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"mode":"photo","photoSize":"passport","photoCount":99}' });
  assert.equal(tooMany.status, 400);
  const pv = await fetch(`${base}/api/jobs/${job.id}/preview.pdf`);
  assert.equal(pv.headers.get('content-type'), 'application/pdf');
  const doc = await PDFDocument.load(Buffer.from(await pv.arrayBuffer()));
  assert.equal(doc.getPageCount(), 1);
  const { width, height } = doc.getPage(0).getSize();
  assert.ok(Math.abs(width - 595.28) < 1 && Math.abs(height - 841.89) < 1, 'A4 sheet');
});
