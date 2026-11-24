// Free kiosk printers, sideways phone photos, Google Drive links, and "Share → Print".
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrprint-feat-'));
Object.assign(process.env, {
  DATA_DIR: dataDir, DEV_FAKE_PAYMENTS: '0', PAYMENT_MODE: 'upi',
  UPI_ID: 'shop@okaxis', UPI_NAME: 'Test Shop', ADMIN_PASSWORD: 'secret',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', TURSO_DATABASE_URL: '', BLOB_READ_WRITE_TOKEN: '',
});

const { PDFDocument } = require('pdf-lib');
const app = require('../src/server');
const { printers, jobs, init } = require('../src/db');
const pdf = require('../src/pdf');
const { failAndRefund } = require('../src/lifecycle');

let server, base, printer, key;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await init();
  ({ printer, key } = await printers.create({ name: 'Kiosk', bwRate: 200, colorRate: 1000, free: true }));
  await printers.heartbeat(printer.id, { printerReachable: true, ready: true });
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const bridge = (p, body) => fetch(base + p, {
  method: body ? 'POST' : 'GET',
  headers: { Authorization: `Bearer ${key}`, 'X-Printer-Id': printer.id, 'Content-Type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined,
});
const pdfFile = async (pages) => {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([595, 842]);
  return new Blob([Buffer.from(await d.save())], { type: 'application/pdf' });
};
async function uploadAndQuote(pages = 2) {
  const fd = new FormData();
  fd.append('files', await pdfFile(pages), 'a.pdf');
  const job = (await (await fetch(`${base}/api/printers/${printer.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  const q = await (await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pages":"all","copies":2}' })).json();
  return q.job;
}

// A 4×2 (landscape) JPEG.
const TINY_JPG = Buffer.from('/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAABKADAAQAAAABAAAAAgAAAAD/wAARCAACAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD8gPFgA/sbH/QNt/8A2auSrrvFv/MG/wCwbb/+zVyNfcHhn//Z', 'base64');
function withOrientation(jpg, o) {
  // APP1 "Exif" segment with a big-endian TIFF header and one IFD entry: Orientation = o.
  const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]); head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpg.subarray(0, 2), head, body, jpg.subarray(2)]);
}

test('free kiosk printer: no payment, prints, not in earnings, no refund owed on failure', async () => {
  const p = await (await fetch(`${base}/api/printers/${printer.id}`)).json();
  assert.equal(p.free, true);
  const job = await uploadAndQuote(2);
  assert.equal(job.amount, 0);
  const order = await (await fetch(`${base}/api/jobs/${job.id}/order`, { method: 'POST' })).json();
  assert.equal(order.free, true);
  assert.equal(order.job.state, 'paid');
  assert.equal(order.job.payMethod, 'free');
  const handed = await (await bridge('/api/bridge/next')).json();
  assert.equal(handed.id, job.id);
  await bridge(`/api/bridge/jobs/${job.id}/status`, { state: 'done' });
  const start = new Date(); start.setHours(0, 0, 0, 0);
  assert.equal((await jobs.earningsSince(start.getTime())).count, 0);
  assert.equal((await jobs.freeSince(start.getTime())).count, 1);

  const job2 = await uploadAndQuote(1);
  await fetch(`${base}/api/jobs/${job2.id}/order`, { method: 'POST' });
  await failAndRefund(await jobs.get(job2.id), 'media-jam');
  assert.equal((await jobs.get(job2.id)).state, 'failed');

  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64') };
  const html = await (await fetch(`${base}/admin`, { headers: auth })).text();
  assert.match(html, /Free \(kiosk\)/);
  assert.match(html, /class="tag free">FREE/);
  const poster = await (await fetch(`${base}/admin/printers/${printer.id}/poster`, { headers: auth })).text();
  assert.match(poster, /Free printing/);
});

test('admin can switch a printer between paid and free', async () => {
  const { printer: p2 } = await printers.create({ name: 'Paid one', bwRate: 300, colorRate: 1000 });
  assert.equal(p2.free, 0);
  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' };
  const r = await fetch(`${base}/admin/printers/${p2.id}`, { method: 'POST', headers: auth, redirect: 'manual',
    body: 'name=Paid+one&location=&bw=3&color=10&idRate=0&photoRate=0&hasColor=1&enabled=1&free=1' });
  assert.equal(r.status, 302);
  assert.equal((await printers.get(p2.id)).free, 1);
});

test('sideways phone photos are turned upright', async () => {
  assert.equal(pdf.jpegOrientation(TINY_JPG), 1);
  assert.equal(pdf.jpegOrientation(withOrientation(TINY_JPG, 6)), 6);
  for (const [o, portrait] of [[1, false], [6, true], [8, true], [3, false]]) {
    const doc = await pdf.combine([{ buffer: withOrientation(TINY_JPG, o), originalname: 'p.jpg' }]);
    const { width, height } = doc.getPage(0).getSize();
    assert.equal(height > width, portrait, `orientation ${o}`);
    await doc.save();
  }
});

test('Office files get a helpful message', async () => {
  await assert.rejects(pdf.combine([{ buffer: Buffer.from('PK\x03\x04 junk'), originalname: 'cv.docx' }]), /Save it as PDF/);
});

test('Drive link: only Google links are accepted, folders are explained', async () => {
  const post = (url) => fetch(`${base}/api/printers/${printer.id}/jobs-from-link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
  let r = await post('https://example.com/file.pdf');
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Google Drive/);
  r = await post('http://drive.google.com/file/d/abcdefghijklmnop/view');
  assert.equal(r.status, 400);
  r = await post('https://drive.google.com/drive/folders/abcdefghijklmnop');
  assert.match((await r.json()).error, /folder/);
});

test('install manifest offers "Share → Print", and a share without the service worker still works', async () => {
  const m = await (await fetch(`${base}/p/${printer.id}/manifest.webmanifest`)).json();
  assert.equal(m.share_target.action, `/p/${printer.id}/share`);
  assert.equal(m.share_target.method, 'POST');
  assert.equal(m.start_url, `/p/${printer.id}`);

  const fd = new FormData();
  fd.append('files', await pdfFile(3), 'shared.pdf');
  const r = await fetch(`${base}/p/${printer.id}/share`, { method: 'POST', body: fd, redirect: 'manual' });
  assert.equal(r.status, 303);
  const id = new URL(r.headers.get('location'), base).searchParams.get('job');
  assert.ok(id);
  assert.equal((await jobs.get(id)).source_pages, 3);

  const empty = await fetch(`${base}/p/${printer.id}/share`, { method: 'POST', body: new FormData(), redirect: 'manual' });
  assert.match(empty.headers.get('location'), /share=failed/);
});

test('ink levels from the bridge show in admin, and refill counters reset', async () => {
  await bridge('/api/bridge/heartbeat', {
    printerReachable: true, ready: true, printer: 'EPSON L3150 Series', reasons: ['marker-supply-low-warning'],
    markers: [
      { name: 'Black ink', color: '#000000', type: 'ink', level: 64, low: 10 },
      { name: 'Cyan ink', color: '#00FFFF', type: 'ink', level: 7, low: 10 },
      { name: 'Magenta ink', color: 'magenta', type: 'ink', level: -3, low: 10 },
    ],
    formats: Array(500).fill('application/x-very-long-format-name'), // extra data is dropped, not cut mid-JSON
  });
  const st = JSON.parse((await printers.get(printer.id)).status_json);
  assert.equal(st.markers.length, 3);
  assert.equal(st.formats, undefined);

  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64') };
  let html = await (await fetch(`${base}/admin`, { headers: auth })).text();
  assert.match(html, /64%/);
  assert.match(html, /class="ink low"/);      // cyan at 7 %
  assert.match(html, /Pages since paper refill: <b>[1-9]/);

  const r = await fetch(`${base}/admin/printers/${printer.id}/refilled`, {
    method: 'POST', redirect: 'manual', headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'what=paper',
  });
  assert.equal(r.status, 302);
  html = await (await fetch(`${base}/admin`, { headers: auth })).text();
  assert.match(html, /Pages since paper refill: <b>0<\/b>/);
  assert.match(html, /Pages since ink refill: <b>[1-9]/);
});

test('bridge test page is this printer\'s QR poster as a PDF', async () => {
  assert.equal((await fetch(`${base}/api/bridge/test-page.pdf`)).status, 401);
  const r = await bridge('/api/bridge/test-page.pdf');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  const doc = await PDFDocument.load(Buffer.from(await r.arrayBuffer()));
  assert.equal(doc.getPageCount(), 1);
  assert.ok(Math.abs(doc.getPage(0).getWidth() - 595.28) < 1, 'A4');
  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64') };
  const a = await fetch(`${base}/admin/printers/${printer.id}/poster.pdf`, { headers: auth });
  assert.equal(a.headers.get('content-type'), 'application/pdf');
});

test('paper sizes and fit: A3 sheets cost 2×, fill/actual sizes, phone is told the paper', async () => {
  const { printer: p3, key: k3 } = await printers.create({ name: 'A3 shop', bwRate: 200, colorRate: 1000, paperSizes: 'a4,a3' });
  const hb = (body) => fetch(`${base}/api/bridge/heartbeat`, { method: 'POST', body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${k3}`, 'X-Printer-Id': p3.id, 'Content-Type': 'application/json' } });
  await hb({ printerReachable: true, ready: true });
  const info = await (await fetch(`${base}/api/printers/${p3.id}`)).json();
  assert.deepEqual(info.paperSizes.map((x) => x.key), ['a4', 'a3']);

  // A landscape photo-sized page (like a phone screenshot turned sideways).
  const d = await PDFDocument.create(); d.addPage([800, 400]); d.addPage([595.28, 841.89]);
  const fd = new FormData();
  fd.append('files', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 'x.pdf');
  const job = (await (await fetch(`${base}/api/printers/${p3.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  const quote = async (body) => {
    const r = await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pages: 'all', copies: 1, ...body }) });
    return { status: r.status, body: await r.json() };
  };
  const sizes = async () => {
    const doc = await PDFDocument.load(Buffer.from(await (await fetch(`${base}/api/jobs/${job.id}/preview.pdf`)).arrayBuffer()));
    return doc.getPages().map((pg) => pg.getSize()).map(({ width, height }) => [Math.round(width), Math.round(height)]);
  };

  let q = await quote({ paper: 'a4', fit: 'fit' });
  assert.equal(q.body.job.amount, 2 * 200);
  assert.deepEqual(await sizes(), [[842, 595], [595, 842]]);    // auto: landscape sheet for the wide page

  q = await quote({ paper: 'a3', fit: 'fill', orient: 'portrait' });
  assert.equal(q.body.job.amount, 2 * 200 * 2);                   // A3 = 2× price
  assert.deepEqual(await sizes(), [[842, 1191], [842, 1191]]);    // portrait A3 forced
  assert.equal(q.body.job.options.fit, 'fill');

  q = await quote({ paper: 'a3', fit: 'actual' });
  assert.deepEqual(await sizes(), [[1191, 842], [842, 1191]]);

  q = await quote({ paper: 'legal' });
  assert.equal(q.status, 400);
  assert.match(q.body.error, /not available/);

  // Paid → the phone gets the A3 paper name with the job.
  await quote({ paper: 'a3' });
  await jobs.set(job.id, { state: 'paid', pay_method: 'test', payment_id: 'test_1', paid_at: Date.now() });
  const handed = await (await fetch(`${base}/api/bridge/next`, { headers: { Authorization: `Bearer ${k3}`, 'X-Printer-Id': p3.id } })).json();
  assert.equal(handed.media, 'iso_a3_297x420mm');

  // Small print and passport photos on A3 too.
  const pdfMod = require('../src/pdf');
  const src = Buffer.from(await d.save());
  const small = await pdfMod.layout(src, 2, { mode: 'small', pages: 'all', perSheet: 2, paper: 'a3' });
  const sd = await PDFDocument.load(small.bytes);
  assert.equal(Math.round(sd.getPage(0).getWidth()), 1191);
  await assert.rejects(pdfMod.layout(src, 2, { mode: 'photo', pages: '1', photoSize: 'passport', photoCount: 25, paper: 'a5' }), /fit on one A5/);
});

test('admin shows a phone setup QR with the new key', async () => {
  const auth = { Authorization: 'Basic ' + Buffer.from('a:secret').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' };
  const html = await (await fetch(`${base}/admin/printers`, { method: 'POST', headers: auth, body: 'name=Setup+test&bw=2&color=10&hasColor=1' })).text();
  assert.match(html, /Scan with the Print Bridge app/);
  assert.match(html, /<svg/);
  const key = html.match(/Bridge key<br><span class="key">([^<]+)</)[1];
  const id = html.match(/Printer ID<br><span class="key">([^<]+)</)[1];
  assert.ok(await printers.checkKey(id, key), 'key on the page works');
  const reset = await (await fetch(`${base}/admin/printers/${id}/reset-key`, { method: 'POST', headers: auth })).text();
  assert.match(reset, /Scan with the Print Bridge app/);
});

test('adjust & crop: only the chosen part prints, per page or for all pages', async () => {
  const { printer: p4 } = await printers.create({ name: 'Crop shop', bwRate: 200, colorRate: 1000 });
  await printers.heartbeat(p4.id, { printerReachable: true, ready: true });
  const d = await PDFDocument.create(); d.addPage([600, 800]); d.addPage([600, 800]);
  const fd = new FormData();
  fd.append('files', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 'c.pdf');
  const job = (await (await fetch(`${base}/api/printers/${p4.id}/jobs`, { method: 'POST', body: fd })).json()).job;
  const src = await fetch(`${base}/api/jobs/${job.id}/source.pdf`);
  assert.equal(src.headers.get('content-type'), 'application/pdf');

  const quote = async (crops, fit = 'actual') => {
    const r = await fetch(`${base}/api/jobs/${job.id}/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pages: 'all', copies: 1, paper: 'a4', fit, crops }) });
    assert.equal(r.status, 200);
    const doc = await PDFDocument.load(Buffer.from(await (await fetch(`${base}/api/jobs/${job.id}/preview.pdf`)).arrayBuffer()));
    return { job: (await r.json()).job, doc };
  };
  // Crop a wide strip from page 1 only → its sheet turns landscape; page 2 stays portrait.
  let { job: j, doc } = await quote({ 0: [0, 0, 1, 0.3] }, 'fit');
  assert.deepEqual(j.options.crops, { 0: [0, 0, 1, 0.3] });
  assert.ok(doc.getPage(0).getWidth() > doc.getPage(0).getHeight());
  assert.ok(doc.getPage(1).getWidth() < doc.getPage(1).getHeight());
  // Same crop on all pages; junk is ignored, whole-page crop means none.
  ({ job: j } = await quote({ all: [0.1, 0.1, 0.6, 0.9], x: 'junk', 5: [0, 0, 1, 1] }));
  assert.deepEqual(j.options.crops, { all: [0.1, 0.1, 0.6, 0.9] });
  ({ job: j } = await quote({ all: [0, 0, 1, 1] }));
  assert.equal(j.options.crops, undefined);
});

test('ID card sides: side by side, back below front, front only', async () => {
  const src = await PDFDocument.create();
  for (let i = 0; i < 2; i++) src.addPage([600, 380]).drawRectangle({ x: 20, y: 20, width: 100, height: 60 });
  const bytes = Buffer.from(await src.save());
  const cards = async (sides, sets) => {
    const out = await pdf.layout(bytes, 2, { mode: 'idcard', pages: '1-2', cardsPerSheet: sets, sides });
    const doc = await PDFDocument.load(out.bytes);
    const { PDFArray } = require('pdf-lib');
    const c = doc.getPage(0).node.Contents();
    const streams = c instanceof PDFArray ? c.asArray().map((r) => doc.context.lookup(r)) : [c];
    const text = streams.map((st) => { const raw = Buffer.from(st.getContents ? st.getContents() : st.contents);
      try { return require('zlib').inflateSync(raw).toString('latin1'); } catch { return raw.toString('latin1'); } }).join('\n');
    return { sheets: out.sheets, placed: (text.match(/\/\S+ Do/g) || []).length };
  };
  assert.deepEqual(await cards('both', 2), { sheets: 1, placed: 4 });
  assert.deepEqual(await cards('stacked', 4), { sheets: 1, placed: 8 });
  assert.deepEqual(await cards('front', 4), { sheets: 1, placed: 4 });
  assert.deepEqual(await cards('nonsense', 1), { sheets: 1, placed: 2 }); // falls back to side by side
});
