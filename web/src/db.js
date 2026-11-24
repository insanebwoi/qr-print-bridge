const fs = require('fs');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');
const config = require('./config');

/**
 * libSQL (SQLite-compatible) database.
 *  - On Vercel: a Turso database (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN), because Vercel keeps no files.
 *  - Locally: the file data/print.db.
 * Every function here is async.
 */
let client = null;
function getClient() {
  if (client) return client;
  if (!config.dbUrl) throw new DbNotConfigured();
  if (config.dbUrl.startsWith('file:')) fs.mkdirSync(config.dataDir, { recursive: true });
  client = createClient({ url: config.dbUrl, authToken: config.dbToken || undefined });
  return client;
}

class DbNotConfigured extends Error {
  constructor() { super('Database not configured: set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN'); }
}

const rowsOf = (r) => r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));
const all = async (sql, args = []) => rowsOf(await getClient().execute({ sql, args }));
const one = async (sql, args = []) => (await all(sql, args))[0];
const run = async (sql, args = []) => ({ changes: (await getClient().execute({ sql, args })).rowsAffected });

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS printers (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    location    TEXT NOT NULL DEFAULT '',
    key_hash    TEXT NOT NULL,
    bw_rate     INTEGER NOT NULL,          -- paise per printed page
    color_rate  INTEGER NOT NULL,
    id_rate     INTEGER NOT NULL DEFAULT 0,  -- paise per ID-card sheet; 0 = normal page rate
    photo_rate  INTEGER NOT NULL DEFAULT 0,  -- paise per passport-photo sheet; 0 = normal page rate
    has_color   INTEGER NOT NULL DEFAULT 1,
    free        INTEGER NOT NULL DEFAULT 0,  -- 1 = kiosk: prints without payment
    paper_sizes TEXT NOT NULL DEFAULT 'a4',  -- sheet sizes loaded/offered, e.g. 'a4,a3'
    enabled     INTEGER NOT NULL DEFAULT 1,
    last_seen   INTEGER,                   -- ms, last heartbeat
    ready       INTEGER NOT NULL DEFAULT 0,
    status_json TEXT NOT NULL DEFAULT '{}',
    created_at  INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id             TEXT PRIMARY KEY,
    printer_id     TEXT NOT NULL REFERENCES printers(id),
    state          TEXT NOT NULL,
    mode           TEXT NOT NULL DEFAULT 'document', -- document | small | idcard | photo
    options_json   TEXT NOT NULL DEFAULT '{}',
    file_names     TEXT NOT NULL DEFAULT '',
    source_pages   INTEGER NOT NULL DEFAULT 0,
    pages_spec     TEXT NOT NULL DEFAULT 'all',
    print_pages    INTEGER NOT NULL DEFAULT 0,
    copies         INTEGER NOT NULL DEFAULT 1,
    color          INTEGER NOT NULL DEFAULT 0,
    amount         INTEGER NOT NULL DEFAULT 0, -- paise
    quote_amount   INTEGER,
    pay_method     TEXT NOT NULL DEFAULT '',
    upi_ref        TEXT,
    pay_expires    INTEGER,
    order_id       TEXT,
    payment_id     TEXT,
    refund_id      TEXT,
    refund_vpa     TEXT,
    message        TEXT NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    paid_at        INTEGER
  )`,
  'CREATE INDEX IF NOT EXISTS jobs_printer_state ON jobs(printer_id, state)',
  'CREATE INDEX IF NOT EXISTS jobs_order ON jobs(order_id)',
  // Every UPI app notification a listener phone forwarded, and what it matched.
  `CREATE TABLE IF NOT EXISTS upi_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    device_key  TEXT NOT NULL UNIQUE,
    printer_id  TEXT NOT NULL,
    package     TEXT NOT NULL,
    text        TEXT NOT NULL,
    amount      INTEGER,
    job_id      TEXT,
    result      TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  )`,
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)',
];

// For local databases made by an older version.
const MIGRATIONS = [
  "ALTER TABLE jobs ADD COLUMN pay_method TEXT NOT NULL DEFAULT ''",
  'ALTER TABLE jobs ADD COLUMN upi_ref TEXT',
  'ALTER TABLE jobs ADD COLUMN pay_expires INTEGER',
  'ALTER TABLE jobs ADD COLUMN refund_vpa TEXT',
  'ALTER TABLE jobs ADD COLUMN quote_amount INTEGER',
  "ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'document'",
  "ALTER TABLE jobs ADD COLUMN options_json TEXT NOT NULL DEFAULT '{}'",
  'ALTER TABLE printers ADD COLUMN id_rate INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE printers ADD COLUMN photo_rate INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE printers ADD COLUMN free INTEGER NOT NULL DEFAULT 0',
  "ALTER TABLE printers ADD COLUMN paper_sizes TEXT NOT NULL DEFAULT 'a4'",
  "ALTER TABLE printers ADD COLUMN pay_check TEXT NOT NULL DEFAULT 'both'",
];

let ready = null;
/** Creates tables on first use. Safe to call on every request. */
function init() {
  ready ??= (async () => {
    const c = getClient();
    await c.batch(SCHEMA, 'write');
    for (const sql of MIGRATIONS) {
      try { await c.execute(sql); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
    }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

const now = () => Date.now();
const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');
const randomId = () => {
  const ABC = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return [...crypto.randomBytes(16)].map((b) => ABC[b % ABC.length]).join('');
};
const placeholders = (n) => Array(n).fill('?').join(',');

const str = (v, n) => String(v ?? '').slice(0, n);
/** The parts of a bridge heartbeat worth keeping, size-limited so it always stays valid JSON. */
function statusOf(b) {
  return {
    appVersion: str(b.appVersion, 20), printerReachable: Boolean(b.printerReachable), ready: Boolean(b.ready),
    printer: str(b.printer, 100), state: Number(b.state) || 0, error: str(b.error, 300), stateMessage: str(b.stateMessage, 200),
    reasons: (Array.isArray(b.reasons) ? b.reasons : []).slice(0, 20).map((r) => str(r, 60)),
    media: (Array.isArray(b.media) ? b.media : []).slice(0, 40).map((m) => str(m, 50)),
    markers: (Array.isArray(b.markers) ? b.markers : []).slice(0, 12).map((m) => ({
      name: str(m?.name, 40), color: str(m?.color, 30), type: str(m?.type, 30),
      level: Number.isFinite(Number(m?.level)) ? Math.trunc(Number(m.level)) : -2,
      low: Number.isFinite(Number(m?.low)) ? Math.trunc(Number(m.low)) : 10,
    })),
  };
}

const PAY_CHECKS = ['both', 'manual', 'auto'];

const printers = {
  all: () => all('SELECT * FROM printers ORDER BY created_at'),
  get: (id) => one('SELECT * FROM printers WHERE id = ?', [id]),

  /** Returns the printer and its bridge key. The key is shown once and only its hash is kept. */
  async create({ name, location = '', bwRate, colorRate, idRate = 0, photoRate = 0, hasColor = true, free = false, paperSizes = 'a4', payCheck = 'both' }) {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'printer';
    const id = `${base}-${crypto.randomBytes(2).toString('hex')}`;
    const key = crypto.randomBytes(24).toString('base64url');
    await run(`INSERT INTO printers (id, name, location, key_hash, bw_rate, color_rate, id_rate, photo_rate, has_color, free, paper_sizes, pay_check, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, name, location, hashKey(key), bwRate, colorRate, idRate, photoRate, hasColor ? 1 : 0, free ? 1 : 0, paperSizes, PAY_CHECKS.includes(payCheck) ? payCheck : 'both', now()]);
    return { printer: await printers.get(id), key };
  },

  async resetKey(id) {
    const key = crypto.randomBytes(24).toString('base64url');
    await run('UPDATE printers SET key_hash = ? WHERE id = ?', [hashKey(key), id]);
    return key;
  },

  update: (id, { name, location, bwRate, colorRate, idRate = 0, photoRate = 0, hasColor, enabled, free = false, paperSizes = 'a4', payCheck = 'both' }) =>
    run('UPDATE printers SET name = ?, location = ?, bw_rate = ?, color_rate = ?, id_rate = ?, photo_rate = ?, has_color = ?, enabled = ?, free = ?, paper_sizes = ?, pay_check = ? WHERE id = ?',
      [name, location, bwRate, colorRate, idRate, photoRate, hasColor ? 1 : 0, enabled ? 1 : 0, free ? 1 : 0, paperSizes, PAY_CHECKS.includes(payCheck) ? payCheck : 'both', id]),

  /** UPI payment check: 'both' = listener + owner's buttons, 'manual' = owner's buttons only, 'auto' = listener only. */
  payCheck: (p) => (PAY_CHECKS.includes(p?.pay_check) ? p.pay_check : 'both'),

  /** Paper size keys this printer offers, A4 first. */
  sizes: (p) => String(p.paper_sizes || 'a4').split(',').map((x) => x.trim()).filter(Boolean),

  /** Price in paise for one printed sheet of this print type. */
  rate(p, mode, color) {
    const page = color && p.has_color ? p.color_rate : p.bw_rate;
    if (mode === 'idcard') return p.id_rate || page;
    if (mode === 'photo') return p.photo_rate || page;
    return page;
  },

  async checkKey(id, key) {
    if (!id || !key) return null;
    const p = await printers.get(id);
    if (!p) return null;
    const a = Buffer.from(p.key_hash, 'hex');
    const b = Buffer.from(hashKey(key), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? p : null;
  },

  heartbeat: (id, body) => run('UPDATE printers SET last_seen = ?, ready = ?, status_json = ? WHERE id = ?',
    [now(), body.ready && body.printerReachable ? 1 : 0, JSON.stringify(statusOf(body)), id]),

  isOnline: (p) => Boolean(p && p.last_seen && now() - p.last_seen < config.heartbeatTimeoutMs),
  canPrint: (p) => Boolean(p && p.enabled && printers.isOnline(p) && p.ready),
};

const jobs = {
  get: (id) => one('SELECT * FROM jobs WHERE id = ?', [id]),
  byOrder: (orderId) => one('SELECT * FROM jobs WHERE order_id = ?', [orderId]),
  recent: (limit = 100) => all(`SELECT * FROM jobs WHERE state NOT IN ('uploaded','quoted','expired')
                                ORDER BY created_at DESC LIMIT ?`, [limit]),

  async create(printerId, fileNames, sourcePages) {
    const id = randomId();
    const t = now();
    await run(`INSERT INTO jobs (id, printer_id, state, file_names, source_pages, created_at, updated_at)
               VALUES (?, ?, 'uploaded', ?, ?, ?, ?)`, [id, printerId, fileNames, sourcePages, t, t]);
    return id;
  },

  set(id, fields) {
    const keys = Object.keys(fields);
    const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
    return run(`UPDATE jobs SET ${sets} WHERE id = ?`, [...keys.map((k) => fields[k]), now(), id]);
  },

  /** Moves a job between states only if it is still in one of the expected states. True if it moved. */
  async transition(id, from, to, fields = {}) {
    const keys = Object.keys(fields);
    const sets = ['state = ?', ...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
    const res = await run(`UPDATE jobs SET ${sets} WHERE id = ? AND state IN (${placeholders(from.length)})`,
      [to, ...keys.map((k) => fields[k]), now(), id, ...from]);
    return res.changes === 1;
  },

  nextPaid: (printerId) => one(`SELECT * FROM jobs WHERE printer_id = ? AND state = 'paid' ORDER BY paid_at LIMIT 1`, [printerId]),
  olderThan: (states, ms) => all(`SELECT * FROM jobs WHERE state IN (${placeholders(states.length)}) AND updated_at < ?`,
    [...states, now() - ms]),

  /** UPI orders still waiting for money. */
  awaitingUpi: (graceMs = 0) => all(`SELECT * FROM jobs WHERE state = 'awaiting_payment' AND pay_method = 'upi' AND pay_expires > ?`,
    [now() - graceMs]),
  awaitingUpiFor: (printerId, graceMs = 0) => all(`SELECT * FROM jobs WHERE printer_id = ? AND state = 'awaiting_payment' AND pay_method = 'upi'
                                AND pay_expires > ? ORDER BY created_at`, [printerId, now() - graceMs]),
  forPrinter: (printerId, limit = 60) => all(`SELECT * FROM jobs WHERE printer_id = ? AND state NOT IN ('uploaded', 'quoted')
                                ORDER BY created_at DESC LIMIT ?`, [printerId, limit]),
  refundsOwed: () => all(`SELECT * FROM jobs WHERE state = 'refund_owed' ORDER BY updated_at DESC`),

  earningsSince: (ms) => one(`SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(print_pages * copies), 0) AS sheets
                              FROM jobs WHERE state = 'done' AND paid_at >= ? AND pay_method NOT IN ('test', 'fake', 'free')`, [ms]),
  /** Sheets printed by one printer since a time (for "pages since paper/ink refill"). */
  sheetsSince: async (printerId, ms) => (await one(`SELECT COALESCE(SUM(print_pages * copies), 0) AS n FROM jobs
                              WHERE printer_id = ? AND state = 'done' AND updated_at >= ?`, [printerId, ms])).n,
  freeSince: (ms) => one(`SELECT COUNT(*) AS count, COALESCE(SUM(print_pages * copies), 0) AS sheets
                          FROM jobs WHERE state = 'done' AND paid_at >= ? AND pay_method = 'free'`, [ms]),
};

const upiEvents = {
  async add(e) {
    const res = await run(`INSERT OR IGNORE INTO upi_events (device_key, printer_id, package, text, amount, job_id, result, created_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.deviceKey, e.printerId, e.package, e.text, e.amount ?? null, e.jobId ?? null, e.result, now()]);
    return res.changes === 1; // false = this exact notification was already handled
  },
  setResult: (deviceKey, jobId, result, amount) =>
    run('UPDATE upi_events SET job_id = ?, result = ?, amount = ? WHERE device_key = ?', [jobId, result, amount ?? null, deviceKey]),
  recent: (limit = 50) => all('SELECT * FROM upi_events ORDER BY id DESC LIMIT ?', [limit]),
  purgeOlderThan: (ms) => run('DELETE FROM upi_events WHERE created_at < ?', [now() - ms]),
};

/** Small key/value store, e.g. when cleanup last ran (shared by all server instances). */
const meta = {
  get: async (k) => (await one('SELECT v FROM meta WHERE k = ?', [k]))?.v ?? null,
  set: (k, v) => run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [k, String(v)]),
  /** Atomically claims a once-per-interval task. True for exactly one caller per interval. */
  async claim(k, intervalMs) {
    const t = now();
    await run('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)', [k, '0']);
    const res = await run('UPDATE meta SET v = ? WHERE k = ? AND CAST(v AS INTEGER) < ?', [String(t), k, t - intervalMs]);
    return res.changes === 1;
  },
};

module.exports = { init, printers, jobs, upiEvents, meta, DbNotConfigured, rawRun: run };
