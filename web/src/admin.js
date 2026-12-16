const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { posterPdf } = require('./poster');
const { PAPERS } = require('./pdf');
const config = require('./config');
const { printers, jobs, upiEvents, meta } = require('./db');
const { failAndRefund, log, testModeUntil, setTestMode } = require('./lifecycle');

const router = express.Router();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rupees = (p) => '₹' + (p / 100).toFixed(p % 100 ? 2 : 0);
const toPaise = (v) => Math.max(0, Math.round(Number(v) * 100) || 0);
const qrUrl = (id) => `${config.publicUrl}/p/${encodeURIComponent(id)}`;
const ago = (ms) => {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

// HTTP Basic auth with ADMIN_PASSWORD (any user name). Admin is switched off if no password is set.
router.use('/admin', (req, res, next) => {
  if (!config.adminPassword) return res.status(503).send('Set ADMIN_PASSWORD in .env to use the admin page.');
  const [scheme, value] = (req.get('authorization') || '').split(' ');
  const pass = scheme === 'Basic' && value ? Buffer.from(value, 'base64').toString().split(':').slice(1).join(':') : '';
  const a = Buffer.from(crypto.createHash('sha256').update(pass).digest('hex'));
  const b = Buffer.from(crypto.createHash('sha256').update(config.adminPassword).digest('hex'));
  if (!crypto.timingSafeEqual(a, b)) {
    res.set('WWW-Authenticate', 'Basic realm="Print admin"');
    return res.status(401).send('Login required');
  }
  // Forms only from this site (stops other websites posting with your saved login).
  if (req.method === 'POST') {
    const origin = req.get('origin');
    if (origin && new URL(origin).host !== req.get('host')) return res.status(403).send('Bad origin');
  }
  next();
});
router.use('/admin', express.urlencoded({ extended: false }));

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--bg:#f8fafc;--ok:#15803d;--bad:#b91c1c;--accent:#2563eb}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:1100px;margin:0 auto;padding:20px 16px 40px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px}
.muted{color:var(--muted)}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-top:16px}
.card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px}.big{font-size:24px;font-weight:800}
.tbl{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden;display:block;overflow-x:auto}
.tbl th,.tbl td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top;white-space:nowrap}.tbl th{font-size:13px;color:var(--muted)}
.ok{color:var(--ok);font-weight:700}.bad{color:var(--bad);font-weight:700}
form.inline{display:inline}input,select{font:inherit;padding:7px 9px;border:1px solid var(--line);border-radius:8px;max-width:100%}
button,.btn{font:inherit;font-weight:650;padding:7px 12px;border-radius:8px;border:0;background:var(--accent);color:#fff;cursor:pointer;text-decoration:none;display:inline-block}
button.gray,.btn.gray{background:#e2e8f0;color:var(--ink)}.grid{display:flex;flex-wrap:wrap;gap:8px;align-items:end}.grid label{display:flex;flex-direction:column;font-size:13px;color:var(--muted);gap:3px}
code,.key{font-family:ui-monospace,Menlo,monospace;background:#eef2ff;padding:2px 6px;border-radius:6px;word-break:break-all}
.notice{background:#fef3c7;border-radius:10px;padding:12px 14px;margin:14px 0}.notice.ok-notice{background:#dcfce7;color:#14532d}.notice.test{background:#fee2e2;color:#991b1b}
.tag{background:#fee2e2;color:#991b1b;font-size:11px;font-weight:800;padding:2px 6px;border-radius:6px}.tag.free{background:#dcfce7;color:#166534}
.small{font-size:12.5px}.papers{display:flex;flex-wrap:wrap;gap:4px 10px;color:var(--ink);font-size:13px;max-width:260px}.inks{margin-top:8px;display:grid;gap:4px;min-width:200px}.ink{display:grid;grid-template-columns:62px 1fr 38px;gap:6px;align-items:center;font-size:12.5px}
.ink-n{overflow:hidden;text-overflow:ellipsis;color:var(--muted)}.ink-bar{height:9px;background:#e2e8f0;border-radius:5px;overflow:hidden}.ink-bar i{display:block;height:100%}
.ink.low .ink-v,.ink.low .ink-n{color:var(--bad);font-weight:700}.counter{margin-top:6px;font-size:13px}button.mini{padding:3px 8px;font-size:12px}
</style><link rel="stylesheet" href="/delogen.css"></head><body><div class="wrap">${body}</div></body></html>`;
}

// Ink colours by name, for printers that don't send a colour code.
const INK = { black: '#111827', cyan: '#06b6d4', magenta: '#d946ef', yellow: '#eab308', photo: '#374151', grey: '#6b7280', gray: '#6b7280' };
function inkColor(m) {
  const code = (m.color || '').match(/#[0-9a-f]{6}/i)?.[0];
  if (code) return code;
  const k = Object.keys(INK).find((c) => `${m.name} ${m.color}`.toLowerCase().includes(c));
  return k ? INK[k] : '#64748b';
}
/** Ink bars from the printer's own report (marker-levels). */
function inkHtml(st) {
  const ms = st.markers || [];
  if (!ms.length) return st.printer ? '<div class="muted small">Ink: not reported by this printer — use the page counter</div>' : '';
  return `<div class="inks">${ms.map((m) => {
    const known = m.level >= 0;
    const pct = known ? Math.min(100, m.level) : 0;
    const low = known && m.level <= Math.max(m.low, 5);
    const label = known ? `${m.level}%` : m.level === -3 ? 'OK' : '?';
    return `<div class="ink${low ? ' low' : ''}" title="${esc(m.name)}"><span class="ink-n">${esc(m.name.replace(/\s*(ink|cartridge|bottle|tank)\s*/gi, ' ').trim() || m.name)}</span>
      <span class="ink-bar"><i style="width:${pct}%;background:${inkColor(m)}"></i></span><span class="ink-v">${label}</span></div>`;
  }).join('')}</div>`;
}

/** Paper size tick boxes. Sizes the printer itself reports are marked with a dot. */
function paperBoxes(p, st) {
  const have = new Set(printers.sizes(p));
  const reported = (st.media || []).join(' ');
  return `<label>Paper sizes<span class="papers">${Object.entries(PAPERS).map(([k, v]) => {
    const supports = reported.includes(v.media.split('_').pop());
    return `<span><input type="checkbox" name="paper" value="${k}"${have.has(k) ? ' checked' : ''}> ${v.label}${v.factor > 1 ? ` (×${v.factor})` : ''}${supports ? ' <b title="This printer reports this size">•</b>' : ''}</span>`;
  }).join('')}</span></label>`;
}
const paperSizesFrom = (body) => {
  const list = [].concat(body.paper || []).filter((k) => PAPERS[k]);
  return (list.length ? [...new Set(list)] : ['a4']).sort((a, b) => (a === 'a4' ? -1 : b === 'a4' ? 1 : 0)).join(',');
};

const STATE_CLASS = { done: 'ok', failed: 'bad', refunded: 'bad', refund_failed: 'bad', refund_owed: 'bad', stuck: 'bad', rejected: 'bad' };

async function upiSection() {
  if (!config.paymentMethods.includes('upi')) return '';
  const owed = await jobs.refundsOwed();
  const owedRows = owed.map((j) => {
    const link = j.refund_vpa ? `upi://pay?${new URLSearchParams({ pa: j.refund_vpa, am: (j.amount / 100).toFixed(2), cu: 'INR', tn: `Refund ${j.id}` })}` : '';
    return `<tr><td><code>${esc(j.id)}</code></td><td>${rupees(j.amount)}</td>
      <td>${j.refund_vpa ? `<code>${esc(j.refund_vpa)}</code>` : '<span class="muted">customer hasn\'t entered a UPI ID yet</span>'}</td>
      <td><span class="muted" style="white-space:normal">${esc(j.message)}</span></td>
      <td>${link ? `<a class="btn gray" href="${esc(link)}">Pay from this phone</a> ` : ''}
        <form method="post" action="/admin/jobs/${esc(j.id)}/refunded" class="inline" onsubmit="return confirm('Mark ${rupees(j.amount)} as refunded?')"><button>Mark refunded</button></form></td></tr>`;
  }).join('');
  const events = (await upiEvents.recent(30)).map((e) => `<tr>
      <td>${new Date(e.created_at).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'medium' })}</td>
      <td>${esc(e.package.split('.').slice(-2).join('.'))}</td>
      <td style="white-space:normal;min-width:260px">${esc(e.text)}</td>
      <td>${e.amount != null ? rupees(e.amount) : ''}</td>
      <td class="${e.job_id ? 'ok' : ''}" style="white-space:normal">${esc(e.result)}${e.job_id ? `<br><code>${esc(e.job_id)}</code>` : ''}</td></tr>`).join('');
  return `
    <h2>Refunds owed (direct UPI)</h2>
    <p class="muted">These orders were paid but could not print. Send the money back from your UPI app, then press Mark refunded.</p>
    <table class="tbl"><tr><th>Order</th><th>Amount</th><th>Send to</th><th>Reason</th><th></th></tr>${owedRows || '<tr><td colspan="5" class="muted">None.</td></tr>'}</table>
    <h2>UPI notifications</h2>
    <p class="muted">What the listener phone saw, and which order it paid. Payments go to <code>${esc(config.upi.vpa)}</code>.</p>
    <table class="tbl"><tr><th>Time</th><th>App</th><th>Notification</th><th>Amount</th><th>Result</th></tr>${events || '<tr><td colspan="5" class="muted">Nothing yet.</td></tr>'}</table>`;
}

router.get('/admin', async (req, res) => {
  const pricesSaved = req.query.prices ? await printers.get(String(req.query.prices)) : null;
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const today = await jobs.earningsSince(startOfDay.getTime());
  const month = await jobs.earningsSince(new Date(startOfDay.getFullYear(), startOfDay.getMonth(), 1).getTime());
  const list = await printers.all();
  const recent = await jobs.recent(100);
  const upiHtml = await upiSection();
  const testUntil = await testModeUntil();
  const freeToday = await jobs.freeSince(startOfDay.getTime());

  const warnings = [];
  if (!config.paymentsConfigured && !testUntil) {
    warnings.push('No payment method is set up — customers cannot pay yet. Add UPI_ID and/or the Razorpay keys.');
  }
  if (config.paymentMethods.includes('upi') && list.some((p) => !p.free && printers.payCheck(p) !== 'manual')) {
    const lastEvent = (await upiEvents.recent(1))[0];
    if (!lastEvent || Date.now() - lastEvent.created_at > 24 * 3600_000) {
      warnings.push('Direct UPI: no payment notification received in the last 24 hours. Check that a bridge phone has "Payment listener" switched on.');
    }
  }
  // Razorpay set up but not offered: say exactly why.
  const d = config.paymentDiag;
  if (!config.paymentMethods.includes('razorpay')) {
    if (!d.keyIdName && !d.secretName && !d.otherRazorpayNames.length) {
      warnings.push('Razorpay is off: no Razorpay setting reached this deployment. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Vercel with "Production" ticked, then redeploy.');
    } else if (!d.keyIdName || !d.secretName) {
      warnings.push(`Razorpay is off: ${!d.keyIdName ? 'the Key ID (RAZORPAY_KEY_ID)' : 'the Key Secret (RAZORPAY_KEY_SECRET)'} is missing or empty.${d.otherRazorpayNames.length ? ` Other Razorpay settings found: ${d.otherRazorpayNames.join(', ')} — rename to RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET.` : ''}`);
    } else if (config.razorpayConfigured) {
      warnings.push(`Razorpay keys are set, but PAYMENT_MODE is "${d.paymentMode}", which hides Razorpay. Change it to "both" (or delete it) and redeploy.`);
    }
  }
  if (d.keyKind === 'unknown') warnings.push('RAZORPAY_KEY_ID does not start with rzp_live_ or rzp_test_. Copy the Key ID again from Razorpay → API Keys.');
  if (config.paymentMethods.includes('razorpay')) {
    if (!config.razorpay.webhookSecret) warnings.push('Razorpay webhook secret not set. Payments still work, but a customer who closes the page mid-payment may need a manual check.');
    if (!config.razorpayLive) warnings.push('Razorpay is in TEST mode (rzp_test_ key): no real money is collected. Switch to rzp_live_ keys after Razorpay activates your account.');
    if (!config.contact.email || !config.contact.phone || !config.contact.address) warnings.push('Razorpay needs your contact details on the site: set CONTACT_EMAIL, CONTACT_PHONE and SHOP_ADDRESS (shown on /contact, /terms, /refunds).');
  }

  const counters = {};
  for (const p of list) {
    const paperAt = Number(await meta.get(`paper_reset_${p.id}`)) || p.created_at;
    const inkAt = Number(await meta.get(`ink_reset_${p.id}`)) || p.created_at;
    counters[p.id] = {
      paper: await jobs.sheetsSince(p.id, paperAt), paperAt,
      ink: await jobs.sheetsSince(p.id, inkAt), inkAt,
    };
  }
  const day = (ms) => new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

  const printerRows = list.map((p) => {
    const c = counters[p.id];
    const st = JSON.parse(p.status_json || '{}');
    const online = printers.isOnline(p);
    const status = !p.enabled ? '<span class="muted">Disabled</span>'
      : !online ? '<span class="bad">Offline</span>'
      : p.ready ? '<span class="ok">Ready</span>'
      : `<span class="bad">${esc((st.reasons || []).join(', ') || st.error || 'Not ready')}</span>`;
    return `<tr>
      <td><b>${esc(p.name)}</b>${p.free ? ' <span class="tag free">FREE</span>' : ''}<br><span class="muted">${esc(p.location)}</span><br><code>${esc(p.id)}</code></td>
      <td>${status}<br><span class="muted">${ago(p.last_seen)}${st.printer ? ' · ' + esc(st.printer) : ''}</span>
        ${inkHtml(st)}
        <div class="counter">Pages since paper refill: <b>${c.paper}</b> <span class="muted">(${day(c.paperAt)})</span>
          <form method="post" action="/admin/printers/${esc(p.id)}/refilled" class="inline"><input type="hidden" name="what" value="paper"><button class="gray mini">Paper refilled</button></form></div>
        <div class="counter">Pages since ink refill: <b>${c.ink}</b> <span class="muted">(${day(c.inkAt)})</span>
          <form method="post" action="/admin/printers/${esc(p.id)}/refilled" class="inline"><input type="hidden" name="what" value="ink"><button class="gray mini">Ink refilled</button></form></div></td>
      <td><form method="post" action="/admin/printers/${esc(p.id)}" class="grid">
        <input type="hidden" name="name" value="${esc(p.name)}"><input type="hidden" name="location" value="${esc(p.location)}">
        <label>B&amp;W ₹/page<input name="bw" size="4" value="${p.bw_rate / 100}"></label>
        <label>Colour ₹/page<input name="color" size="4" value="${p.color_rate / 100}"></label>
        <label title="0 = same as a normal page">ID card ₹/sheet<input name="idRate" size="4" value="${p.id_rate / 100}"></label>
        <label title="0 = same as a normal page">Photos ₹/sheet<input name="photoRate" size="4" value="${p.photo_rate / 100}"></label>
        <label>Colour<select name="hasColor"><option value="1"${p.has_color ? ' selected' : ''}>Yes</option><option value="0"${p.has_color ? '' : ' selected'}>No</option></select></label>
        ${paperBoxes(p, st)}
        <label title="Free = kiosk mode, customers print without paying">Payment<select name="free"><option value="0"${p.free ? '' : ' selected'}>Paid</option><option value="1"${p.free ? ' selected' : ''}>Free (kiosk)</option></select></label>
        <label title="How UPI payments are checked before printing">Payment check<select name="payCheck"><option value="both"${printers.payCheck(p) === 'both' ? ' selected' : ''}>Auto + bridge app buttons</option><option value="manual"${printers.payCheck(p) === 'manual' ? ' selected' : ''}>Bridge app buttons only</option><option value="auto"${printers.payCheck(p) === 'auto' ? ' selected' : ''}>Automatic only (no buttons)</option></select></label>
        <label>Active<select name="enabled"><option value="1"${p.enabled ? ' selected' : ''}>Yes</option><option value="0"${p.enabled ? '' : ' selected'}>No</option></select></label>
        <button>Save</button></form></td>
      <td><a class="btn gray" href="/admin/printers/${esc(p.id)}/poster" target="_blank">QR poster</a> <a class="btn gray" href="/admin/printers/${esc(p.id)}/poster.pdf" target="_blank">PDF</a>
        <form method="post" action="/admin/printers/${esc(p.id)}/reset-key" class="inline" onsubmit="return confirm('This makes a new key and setup QR. The phone stops working until you scan the new QR in the app. Continue?')"><button class="gray">Phone setup QR</button></form></td>
    </tr>`;
  }).join('');

  const jobRows = recent.map((j) => {
    const canRefund = j.payment_id && ['done', 'stuck', 'sent', 'printing', 'refund_failed'].includes(j.state);
    return `<tr>
      <td>${new Date(j.created_at).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' })}</td>
      <td><code>${esc(j.id)}</code></td><td>${esc(j.printer_id)}</td>
      <td>${{ small: 'Small · ', idcard: 'ID card · ', photo: 'Photos · ' }[j.mode] || ''}${j.print_pages} sheet × ${j.copies} ${j.color ? 'Colour' : 'B&amp;W'}</td><td>${rupees(j.amount)}</td>
      <td class="${STATE_CLASS[j.state] || ''}">${['test', 'fake'].includes(j.pay_method) ? '<span class="tag">TEST</span> ' : j.pay_method === 'free' ? '<span class="tag free">FREE</span> ' : ''}${esc(j.state)}${j.message ? `<br><span class="muted" style="white-space:normal">${esc(j.message)}</span>` : ''}</td>
      <td>${canRefund ? `<form method="post" action="/admin/jobs/${esc(j.id)}/refund" class="inline" onsubmit="return confirm('Refund ${rupees(j.amount)} to the customer?')"><button class="gray">Refund</button></form>` : ''}</td>
    </tr>`;
  }).join('');

  res.send(page('Print admin', `
    <h1>${esc(config.shopName)} — admin</h1><div class="muted">Customer link base: ${esc(config.publicUrl)}/p/&lt;printer id&gt;</div>
    ${testUntil ? `<div class="notice test"><b>TEST MODE IS ON</b> — anyone who scans the QR can print without paying${Number.isFinite(testUntil) ? `, until ${new Date(testUntil).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}` : ' (DEV_FAKE_PAYMENTS=1)'}.</div>` : ''}
    ${pricesSaved ? `<div class="notice ok-notice"><b>Prices saved for ${esc(pricesSaved.name)}.</b> The customer page, QR poster, PDF poster and the bridge app's test print use the new prices from now on, and customers already choosing options are charged the new price.
      The printed poster on the wall still shows the old prices — print a new one: bridge app → <b>Print test page (QR poster)</b>, or <a href="/admin/printers/${esc(pricesSaved.id)}/poster.pdf" target="_blank">open the PDF</a>.</div>` : ''}
    ${warnings.map((w) => `<div class="notice">${esc(w)}</div>`).join('')}
    <div class="cards">
      <div class="card"><div class="muted">Today</div><div class="big">${rupees(today.total)}</div><div class="muted">${today.count} orders · ${today.sheets} pages</div></div>
      <div class="card"><div class="muted">This month</div><div class="big">${rupees(month.total)}</div><div class="muted">${month.count} orders · ${month.sheets} pages</div></div>
      ${freeToday.count ? `<div class="card"><div class="muted">Free prints today</div><div class="big">${freeToday.count}</div><div class="muted">${freeToday.sheets} pages · not in earnings</div></div>` : ''}
      <div class="card"><div class="muted">Printers ready</div><div class="big">${list.filter(printers.canPrint).length} / ${list.length}</div></div>
    </div>
    <h2>Test mode</h2>
    <div class="card">
      <p style="margin:0 0 10px">Print without paying, to test the printer, layouts and phone. Test orders are marked <b>TEST</b> and not counted in earnings.
      It switches itself off after the time you choose.</p>
      <form method="post" action="/admin/test-mode" class="inline"><input type="hidden" name="minutes" value="15"><button>${testUntil ? 'Set to' : 'Turn on for'} 15 min</button></form>
      <form method="post" action="/admin/test-mode" class="inline"><input type="hidden" name="minutes" value="60"><button>1 hour</button></form>
      <form method="post" action="/admin/test-mode" class="inline"><input type="hidden" name="minutes" value="240"><button>4 hours</button></form>
      ${testUntil && Number.isFinite(testUntil) ? '<form method="post" action="/admin/test-mode" class="inline"><input type="hidden" name="minutes" value="0"><button class="gray">Turn off now</button></form>' : ''}
    </div>
    <h2>Printers</h2>
    <table class="tbl"><tr><th>Printer</th><th>Status</th><th>Prices</th><th></th></tr>${printerRows || '<tr><td colspan="4" class="muted">No printers yet — add one below.</td></tr>'}</table>
    <h2>Add a printer</h2>
    <form method="post" action="/admin/printers" class="grid card">
      <label>Name<input name="name" required placeholder="Library printer"></label>
      <label>Location<input name="location" placeholder="Ground floor, near the gate"></label>
      <label>B&amp;W ₹/page<input name="bw" size="4" value="${config.defaultBwRate / 100}"></label>
      <label>Colour ₹/page<input name="color" size="4" value="${config.defaultColorRate / 100}"></label>
      <label>ID card ₹/sheet<input name="idRate" size="4" value="20"></label>
      <label>Photos ₹/sheet<input name="photoRate" size="4" value="30"></label>
      <label>Colour<select name="hasColor"><option value="1">Yes</option><option value="0">No</option></select></label>
      ${paperBoxes({ paper_sizes: 'a4' }, {})}
      <label title="Free = kiosk mode, customers print without paying">Payment<select name="free"><option value="0">Paid</option><option value="1">Free (kiosk)</option></select></label>
      <label title="How UPI payments are checked before printing">Payment check<select name="payCheck"><option value="both"${'both' === 'both' ? ' selected' : ''}>Auto + bridge app buttons</option><option value="manual"${'both' === 'manual' ? ' selected' : ''}>Bridge app buttons only</option><option value="auto"${'both' === 'auto' ? ' selected' : ''}>Automatic only (no buttons)</option></select></label>
      <button>Add printer</button>
    </form>
    <h2>Payment settings</h2>
    <table class="tbl"><tr><th>Setting</th><th>Status</th></tr>
      <tr><td>Methods offered</td><td>${esc(config.paymentMethods.map((m) => (m === 'upi' ? 'Direct UPI' : 'Razorpay')).join(' + ') || 'none')}</td></tr>
      <tr><td>PAYMENT_MODE</td><td>${config.paymentDiag.paymentMode === null ? '<span class="muted">not set (offers every method that is set up)</span>' : `<code>${esc(config.paymentDiag.paymentMode)}</code>`}</td></tr>
      <tr><td>UPI ID</td><td>${config.paymentDiag.upiId ? '<span class="ok">set</span>' : config.paymentDiag.upiRaw ? '<span class="bad">not a valid UPI ID</span>' : '<span class="muted">not set</span>'}</td></tr>
      <tr><td>Razorpay Key ID</td><td>${config.paymentDiag.keyIdName ? `<span class="ok">set</span> · ${esc(config.paymentDiag.keyKind)} key · <code>${esc(config.paymentDiag.keyIdName)}</code>` : '<span class="bad">missing</span>'}</td></tr>
      <tr><td>Razorpay Key Secret</td><td>${config.paymentDiag.secretName ? `<span class="ok">set</span> · <code>${esc(config.paymentDiag.secretName)}</code>` : '<span class="bad">missing</span>'}</td></tr>
      <tr><td>Razorpay webhook secret</td><td>${config.paymentDiag.webhookName ? '<span class="ok">set</span>' : '<span class="muted">not set</span>'}</td></tr>
    </table>
    ${upiHtml}
    <h2>Recent orders</h2>
    <table class="tbl"><tr><th>Time</th><th>Order</th><th>Printer</th><th>Pages</th><th>Amount</th><th>State</th><th></th></tr>${jobRows || '<tr><td colspan="7" class="muted">No paid orders yet.</td></tr>'}</table>
  `));
});

/** What the bridge app's "Scan setup QR" button reads: server, printer ID and key in one code. */
const setupLink = (p, key) => `qrprintbridge://setup?${new URLSearchParams({ v: '1', server: config.publicUrl, id: p.id, key })}`;

async function keyPage(p, key, isNew) {
  const qr = await QRCode.toString(setupLink(p, key), { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
  return page('Bridge key', `
    <h1>${isNew ? 'Printer added' : 'New key created'}</h1>
    <div class="notice"><b>Set up the phone now.</b> This key is shown only once. Anyone with this QR or key can act as this printer, so don't share a screenshot of it.</div>
    <div class="card" style="display:flex;flex-wrap:wrap;gap:20px;align-items:center">
      <div style="width:260px;max-width:100%;background:#fff">${qr}</div>
      <div style="flex:1;min-width:220px">
        <b style="font-size:17px">Scan with the Print Bridge app</b>
        <ol style="margin:8px 0 0;padding-left:20px;line-height:1.7">
          <li>Open <b>Print Bridge</b> on the phone next to the printer.</li>
          <li>Tap <b>Scan setup QR</b> and point the camera here.</li>
          <li>Server, printer ID and key fill in by themselves. Then find the printer and press <b>Start bridge</b>.</li>
        </ol>
      </div>
    </div>
    <p class="muted">Or type these into the app by hand:</p>
    <div class="card">
      <p>Server URL<br><span class="key">${esc(config.publicUrl)}</span></p>
      <p>Printer ID<br><span class="key">${esc(p.id)}</span></p>
      <p>Bridge key<br><span class="key">${esc(key)}</span></p>
    </div>
    <p><a class="btn" href="/admin/printers/${esc(p.id)}/poster" target="_blank">Open QR poster</a> <a class="btn gray" href="/admin">Back to admin</a></p>`);
}

router.post('/admin/printers', async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) return res.redirect('/admin');
  const { printer, key } = await printers.create({
    name, location: String(req.body.location || '').trim().slice(0, 100),
    bwRate: toPaise(req.body.bw), colorRate: toPaise(req.body.color),
    idRate: toPaise(req.body.idRate), photoRate: toPaise(req.body.photoRate), hasColor: req.body.hasColor === '1',
    free: req.body.free === '1', paperSizes: paperSizesFrom(req.body), payCheck: String(req.body.payCheck || 'both'),
  });
  log(`printer added ${printer.id}`);
  res.send(await keyPage(printer, key, true));
});

router.post('/admin/printers/:id', async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p) return res.status(404).send('Not found');
  await printers.update(p.id, {
    name: String(req.body.name || p.name).slice(0, 60), location: String(req.body.location ?? p.location).slice(0, 100),
    bwRate: toPaise(req.body.bw), colorRate: toPaise(req.body.color),
    idRate: toPaise(req.body.idRate), photoRate: toPaise(req.body.photoRate),
    hasColor: req.body.hasColor === '1', enabled: req.body.enabled === '1', free: req.body.free === '1', paperSizes: paperSizesFrom(req.body),
    payCheck: String(req.body.payCheck || 'both'),
  });
  // Everything on screen updates by itself; only the paper poster on the wall needs reprinting.
  const q = await printers.get(p.id);
  const changed = ['bw_rate', 'color_rate', 'id_rate', 'photo_rate', 'free', 'has_color', 'paper_sizes'].some((k) => q[k] !== p[k]);
  res.redirect(changed ? `/admin?prices=${encodeURIComponent(p.id)}` : '/admin');
});

router.post('/admin/printers/:id/reset-key', async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p) return res.status(404).send('Not found');
  res.send(await keyPage(p, await printers.resetKey(p.id), false));
});

router.get('/admin/printers/:id/qr.png', async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p) return res.status(404).end();
  res.type('png').send(await QRCode.toBuffer(qrUrl(p.id), { width: 900, margin: 2, errorCorrectionLevel: 'M' }));
});

// The same poster as a PDF (what the bridge app prints as its test page).
router.get('/admin/printers/:id/poster.pdf', async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p) return res.status(404).send('Not found');
  res.type('application/pdf').set('Content-Disposition', `inline; filename="qr-poster-${p.id}.pdf"`).send(await posterPdf(p));
});

// A printable A4 poster to stick next to the printer.
router.get('/admin/printers/:id/poster', async (req, res) => {
  const p = await printers.get(String(req.params.id));
  if (!p) return res.status(404).send('Not found');
  const svg = await QRCode.toString(qrUrl(p.id), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.send(`<!doctype html><html><head><meta charset="utf-8"><title>QR poster — ${esc(p.name)}</title><style>
    @page{size:A4;margin:0}*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#0f172a}
    .sheet{width:210mm;height:297mm;padding:18mm 16mm;display:flex;flex-direction:column;align-items:center;text-align:center}
    .k{font-size:15pt;letter-spacing:.08em;text-transform:uppercase;color:#2563eb;font-weight:800}
    h1{font-size:40pt;line-height:1.05;margin:6mm 0 3mm}.sub{font-size:16pt;color:#475569;margin:0}
    .qr{width:120mm;margin:10mm 0 6mm}.qr svg{width:100%;height:auto;display:block}
    .steps{display:flex;gap:6mm;font-size:14pt;font-weight:700;margin:2mm 0 8mm}.steps span{background:#eff6ff;border-radius:4mm;padding:3mm 5mm}
    .price{font-size:20pt;font-weight:800}.types{display:flex;flex-wrap:wrap;justify-content:center;gap:3mm;margin-top:5mm;font-size:12.5pt;font-weight:650}.types span{border:1px solid #cbd5e1;border-radius:3mm;padding:2mm 4mm}.small{font-size:11pt;color:#64748b;margin-top:auto}
    .noprint{position:fixed;top:10px;right:10px}@media print{.noprint{display:none}}
  </style></head><body>
  <button class="noprint" onclick="print()">Print poster</button>
  <div class="sheet">
    <div class="k">${p.free ? 'Scan · Upload · Print' : 'Scan · Upload · Pay · Print'}</div>
    <h1>Print from your phone</h1>
    <p class="sub">${esc(p.name)}${p.location ? ' — ' + esc(p.location) : ''}</p>
    <div class="qr">${svg}</div>
    <div class="steps">${p.free ? '<span>1 Scan</span><span>2 Choose file or take a photo</span><span>3 Collect</span>' : '<span>1 Scan</span><span>2 Choose file</span><span>3 Pay</span><span>4 Collect</span>'}</div>
    <div class="price">${p.free ? 'Free printing' : `B&amp;W ${rupees(p.bw_rate)} / page${p.has_color ? ` &nbsp;·&nbsp; Colour ${rupees(p.color_rate)} / page` : ''}`}</div>
    <div class="types">
      <span>📄 Documents</span><span>🗒️ Small print (2–16 pages / sheet)</span>
      <span>🪪 ID card front + back${p.free ? '' : ` · ${rupees(printers.rate(p, 'idcard', true))}`}</span><span>🧑 Passport photos${p.free ? '' : ` · ${rupees(printers.rate(p, 'photo', true))} / sheet`}</span><span>📷 Scan with camera</span>
    </div>
    <p class="sub" style="margin-top:4mm">PDF or photos · Google Drive links · Share from WhatsApp${p.free ? '' : ' · Pay by UPI'} · No app needed</p>
    <div class="small">${esc(qrUrl(p.id))}<br>Your file is deleted as soon as it prints.${p.free ? '' : " If it doesn't print, you get a full refund automatically."}</div>
  </div></body></html>`);
});

router.post('/admin/printers/:id/refilled', async (req, res) => {
  const p = await printers.get(String(req.params.id));
  const what = req.body.what === 'ink' ? 'ink' : 'paper';
  if (p) { await meta.set(`${what}_reset_${p.id}`, Date.now()); log(`${what} refilled on ${p.id}`); }
  res.redirect('/admin');
});

router.post('/admin/test-mode', async (req, res) => {
  const minutes = Math.max(0, Math.min(24 * 60, Number(req.body.minutes) || 0));
  await setTestMode(minutes);
  log(minutes ? `test mode on for ${minutes} min` : 'test mode off');
  res.redirect('/admin');
});

router.post('/admin/jobs/:id/refunded', async (req, res) => {
  const j = await jobs.get(String(req.params.id));
  if (j && j.state === 'refund_owed') {
    await jobs.set(j.id, { state: 'refunded', refund_id: 'manual' });
    log(`job ${j.id} refund marked as sent by admin`);
  }
  res.redirect('/admin');
});

router.post('/admin/jobs/:id/refund', async (req, res) => {
  const j = await jobs.get(String(req.params.id));
  if (j && j.payment_id && ['done', 'stuck', 'sent', 'printing', 'refund_failed'].includes(j.state)) {
    await failAndRefund(j, 'Refunded by admin');
  }
  res.redirect('/admin');
});

module.exports = router;
