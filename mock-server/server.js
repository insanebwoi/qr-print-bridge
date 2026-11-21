// Mock job server for testing the bridge app before the real web app exists.
// No dependencies:  node mock-server/server.js
//
// Put a PDF into mock-server/inbox/ and it becomes a "paid" job.
// Name it like  invoice__copies-2__color.pdf  to ask for 2 colour copies.
// Open http://<this-computer-ip>:8080/ to see jobs and the last heartbeat.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT || 8080);
const PRINTER_ID = process.env.PRINTER_ID || 'printer-1';
const KEY = process.env.BRIDGE_KEY || 'test-key';
const INBOX = path.join(__dirname, 'inbox');
const JOBS = path.join(__dirname, 'jobs');
fs.mkdirSync(INBOX, { recursive: true });
fs.mkdirSync(JOBS, { recursive: true });

const jobs = []; // {id, file, copies, color, name, state, message, updated}
let lastHeartbeat = null;
let nextId = 1;
const waiters = [];

function scanInbox() {
  for (const f of fs.readdirSync(INBOX)) {
    if (!f.toLowerCase().endsWith('.pdf')) continue;
    const id = String(nextId++);
    const dest = path.join(JOBS, `${id}.pdf`);
    fs.renameSync(path.join(INBOX, f), dest);
    const copies = Number((f.match(/copies-(\d+)/) || [])[1] || 1);
    const color = /__colou?r/i.test(f);
    jobs.push({ id, file: dest, copies, color, name: f, state: 'paid', message: '', updated: new Date() });
    console.log(`queued job ${id}: ${f} (${copies} copies, ${color ? 'colour' : 'B&W'})`);
  }
  while (waiters.length && jobs.some((j) => j.state === 'paid')) waiters.shift()();
}
setInterval(scanInbox, 1000);

function authed(req) {
  return req.headers['authorization'] === `Bearer ${KEY}` && req.headers['x-printer-id'] === PRINTER_ID;
}

function takeJob(res) {
  const job = jobs.find((j) => j.state === 'paid');
  if (!job) return false;
  // Handed out jobs are not handed out again automatically, so nothing prints twice.
  job.state = 'sent'; job.updated = new Date();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ id: job.id, fileUrl: `/api/bridge/jobs/${job.id}/file`, copies: job.copies, color: job.color, name: job.name }));
  return true;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const rows = jobs.slice().reverse().map((j) =>
      `<tr><td>${j.id}</td><td>${j.name}</td><td>${j.copies}</td><td>${j.color ? 'colour' : 'B&amp;W'}</td><td><b>${j.state}</b> ${j.message || ''}</td><td>${j.updated.toLocaleTimeString()}</td></tr>`).join('');
    res.end(`<meta http-equiv="refresh" content="3"><body style="font-family:system-ui;padding:20px">
      <h2>Mock print server</h2><p>Printer ID <code>${PRINTER_ID}</code> · key <code>${KEY}</code> · drop PDFs into <code>${INBOX}</code></p>
      <h3>Last heartbeat</h3><pre>${lastHeartbeat ? JSON.stringify(lastHeartbeat, null, 2) : 'none yet'}</pre>
      <h3>Jobs</h3><table border="1" cellpadding="6" style="border-collapse:collapse"><tr><th>ID</th><th>File</th><th>Copies</th><th>Mode</th><th>State</th><th>Updated</th></tr>${rows}</table>`);
    return;
  }

  if (!url.pathname.startsWith('/api/bridge/')) { res.writeHead(404); res.end(); return; }
  if (!authed(req)) { res.writeHead(401); res.end(); return; }

  if (req.method === 'GET' && url.pathname === '/api/bridge/next') {
    if (takeJob(res)) return;
    const wait = Math.min(Number(url.searchParams.get('wait') || 0), 30) * 1000;
    let done = false;
    const finish = () => { if (done) return; done = true; if (!takeJob(res)) { res.writeHead(204); res.end(); } };
    waiters.push(finish);
    setTimeout(finish, wait);
    req.on('close', () => { done = true; });
    return;
  }

  let m = url.pathname.match(/^\/api\/bridge\/jobs\/(\w+)\/file$/);
  if (req.method === 'GET' && m) {
    const job = jobs.find((j) => j.id === m[1]);
    if (!job || !fs.existsSync(job.file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    fs.createReadStream(job.file).pipe(res);
    return;
  }

  m = url.pathname.match(/^\/api\/bridge\/jobs\/(\w+)\/status$/);
  if (req.method === 'POST' && m) {
    const body = await readBody(req);
    const job = jobs.find((j) => j.id === m[1]);
    if (!job) { res.writeHead(404); res.end(); return; }
    job.state = body.state; job.message = body.message || ''; job.updated = new Date();
    console.log(`job ${job.id} -> ${job.state} ${job.message}`);
    if (job.state === 'done' || job.state === 'failed') fs.rmSync(job.file, { force: true });
    res.writeHead(204); res.end();
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/bridge/heartbeat') {
    lastHeartbeat = { ...(await readBody(req)), receivedAt: new Date().toISOString() };
    res.writeHead(204); res.end();
    return;
  }

  res.writeHead(404); res.end();
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`Mock server running. In the bridge app use:`);
  for (const ip of ips) console.log(`  Server URL: http://${ip}:${PORT}`);
  console.log(`  Printer ID: ${PRINTER_ID}\n  Bridge key: ${KEY}\nDrop PDFs into ${INBOX}`);
});
