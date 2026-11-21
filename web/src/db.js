const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new DatabaseSync(path.join(config.dataDir, 'print.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS printers (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  location    TEXT NOT NULL DEFAULT '',
  key_hash    TEXT NOT NULL,
  bw_rate     INTEGER NOT NULL,          -- paise per printed page
  color_rate  INTEGER NOT NULL,
  has_color   INTEGER NOT NULL DEFAULT 1,
  enabled     INTEGER NOT NULL DEFAULT 1,
  last_seen   INTEGER,                   -- ms, last heartbeat
  ready       INTEGER NOT NULL DEFAULT 0,
  status_json TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id             TEXT PRIMARY KEY,
  printer_id     TEXT NOT NULL REFERENCES printers(id),
  state          TEXT NOT NULL,          -- uploaded quoted awaiting_payment paid sent printing done failed expired refunded refund_failed stuck
  file_names     TEXT NOT NULL DEFAULT '',
  source_pages   INTEGER NOT NULL DEFAULT 0,
  pages_spec     TEXT NOT NULL DEFAULT 'all',
  print_pages    INTEGER NOT NULL DEFAULT 0,
  copies         INTEGER NOT NULL DEFAULT 1,
  color          INTEGER NOT NULL DEFAULT 0,
  amount         INTEGER NOT NULL DEFAULT 0, -- paise
  order_id       TEXT,
  payment_id     TEXT,
  refund_id      TEXT,
  message        TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  paid_at        INTEGER
);
CREATE INDEX IF NOT EXISTS jobs_printer_state ON jobs(printer_id, state);
CREATE INDEX IF NOT EXISTS jobs_order ON jobs(order_id);
-- Every UPI app notification the listener phone forwarded, and what it matched.
CREATE TABLE IF NOT EXISTS upi_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_key  TEXT NOT NULL UNIQUE,   -- notification key + post time, so a repeat is ignored
  printer_id  TEXT NOT NULL,          -- which bridge phone sent it
  package     TEXT NOT NULL,
  text        TEXT NOT NULL,
  amount      INTEGER,                -- paise, if one was found
  job_id      TEXT,
  result      TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
`);

// Columns added after the first version.
for (const sql of [
  "ALTER TABLE jobs ADD COLUMN pay_method TEXT NOT NULL DEFAULT ''",
  'ALTER TABLE jobs ADD COLUMN upi_ref TEXT',
  'ALTER TABLE jobs ADD COLUMN pay_expires INTEGER',
  'ALTER TABLE jobs ADD COLUMN refund_vpa TEXT',
  'ALTER TABLE jobs ADD COLUMN quote_amount INTEGER',
]) {
  try { db.exec(sql); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
}

const now = () => Date.now();
const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');
const randomId = (bytes) => crypto.randomBytes(bytes).toString('base64url').replace(/[-_]/g, '').slice(0, Math.ceil(bytes * 1.3));

const jobDir = (id) => path.join(config.dataDir, 'jobs', id);

const printers = {
  all: () => db.prepare('SELECT * FROM printers ORDER BY created_at').all(),
  get: (id) => db.prepare('SELECT * FROM printers WHERE id = ?').get(id),

  /** Returns the printer and its bridge key. The key is shown once and only its hash is kept. */
  create({ name, location = '', bwRate, colorRate, hasColor = true }) {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'printer';
    const id = `${base}-${crypto.randomBytes(2).toString('hex')}`;
    const key = crypto.randomBytes(24).toString('base64url');
    db.prepare(`INSERT INTO printers (id, name, location, key_hash, bw_rate, color_rate, has_color, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, name, location, hashKey(key), bwRate, colorRate, hasColor ? 1 : 0, now());
    return { printer: printers.get(id), key };
  },

  resetKey(id) {
    const key = crypto.randomBytes(24).toString('base64url');
    db.prepare('UPDATE printers SET key_hash = ? WHERE id = ?').run(hashKey(key), id);
    return key;
  },

  update(id, { name, location, bwRate, colorRate, hasColor, enabled }) {
    db.prepare(`UPDATE printers SET name = ?, location = ?, bw_rate = ?, color_rate = ?, has_color = ?, enabled = ? WHERE id = ?`)
      .run(name, location, bwRate, colorRate, hasColor ? 1 : 0, enabled ? 1 : 0, id);
  },

  checkKey(id, key) {
    const p = printers.get(id);
    if (!p || !key) return null;
    const a = Buffer.from(p.key_hash, 'hex');
    const b = Buffer.from(hashKey(key), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? p : null;
  },

  heartbeat(id, body) {
    db.prepare('UPDATE printers SET last_seen = ?, ready = ?, status_json = ? WHERE id = ?')
      .run(now(), body.ready && body.printerReachable ? 1 : 0, JSON.stringify(body), id);
  },

  isOnline: (p) => Boolean(p && p.last_seen && now() - p.last_seen < config.heartbeatTimeoutMs),
  canPrint: (p) => Boolean(p && p.enabled && printers.isOnline(p) && p.ready),
};

const jobs = {
  get: (id) => db.prepare('SELECT * FROM jobs WHERE id = ?').get(id),
  byOrder: (orderId) => db.prepare('SELECT * FROM jobs WHERE order_id = ?').get(orderId),
  recent: (limit = 100) => db.prepare(`SELECT * FROM jobs WHERE state NOT IN ('uploaded','quoted','expired')
                                       ORDER BY created_at DESC LIMIT ?`).all(limit),

  create(printerId, fileNames, sourcePages) {
    const id = randomId(12);
    const t = now();
    db.prepare(`INSERT INTO jobs (id, printer_id, state, file_names, source_pages, created_at, updated_at)
                VALUES (?, ?, 'uploaded', ?, ?, ?, ?)`).run(id, printerId, fileNames, sourcePages, t, t);
    return id;
  },

  set(id, fields) {
    const keys = Object.keys(fields);
    const sql = `UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`;
    db.prepare(sql).run(...keys.map((k) => fields[k]), now(), id);
  },

  /** Moves a job between states only if it is still in one of the expected states. Returns true if it moved. */
  transition(id, from, to, fields = {}) {
    const keys = Object.keys(fields);
    const sets = ['state = ?', ...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
    const res = db.prepare(`UPDATE jobs SET ${sets} WHERE id = ? AND state IN (${from.map(() => '?').join(',')})`)
      .run(to, ...keys.map((k) => fields[k]), now(), id, ...from);
    return res.changes === 1;
  },

  nextPaid: (printerId) => db.prepare(`SELECT * FROM jobs WHERE printer_id = ? AND state = 'paid' ORDER BY paid_at LIMIT 1`).get(printerId),
  olderThan: (states, ms) => db.prepare(`SELECT * FROM jobs WHERE state IN (${states.map(() => '?').join(',')}) AND updated_at < ?`)
    .all(...states, now() - ms),

  /** UPI orders still waiting for money. */
  awaitingUpi: (graceMs = 0) => db.prepare(`SELECT * FROM jobs WHERE state = 'awaiting_payment' AND pay_method = 'upi' AND pay_expires > ?`).all(now() - graceMs),
  refundsOwed: () => db.prepare(`SELECT * FROM jobs WHERE state = 'refund_owed' ORDER BY updated_at DESC`).all(),

  earningsSince:(ms) => db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(print_pages * copies), 0) AS sheets
                                     FROM jobs WHERE state = 'done' AND paid_at >= ?`).get(ms),
};

const upiEvents = {
  add(e) {
    const res = db.prepare(`INSERT OR IGNORE INTO upi_events (device_key, printer_id, package, text, amount, job_id, result, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(e.deviceKey, e.printerId, e.package, e.text, e.amount ?? null, e.jobId ?? null, e.result, now());
    return res.changes === 1; // false = this exact notification was already handled
  },
  setResult: (deviceKey, jobId, result, amount) =>
    db.prepare('UPDATE upi_events SET job_id = ?, result = ?, amount = ? WHERE device_key = ?').run(jobId, result, amount ?? null, deviceKey),
  recent: (limit = 50) => db.prepare('SELECT * FROM upi_events ORDER BY id DESC LIMIT ?').all(limit),
  purgeOlderThan: (ms) => db.prepare('DELETE FROM upi_events WHERE created_at < ?').run(now() - ms),
};

module.exports = { db, printers, jobs, upiEvents, jobDir };
