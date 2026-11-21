(() => {
  const $ = (id) => document.getElementById(id);
  const printerId = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '');
  const STORE = `qrprint-job-${printerId}`;
  let printer = null, cfg = {}, job = null, files = [], copies = 1, color = false, pagesMode = 'all', pollTimer = null;

  const rupees = (p) => '₹' + (p / 100).toFixed(p % 100 ? 2 : 0);

  async function api(path, opts = {}) {
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
  }

  function alertBox(msg, bad) {
    const a = $('alert');
    a.hidden = !msg; a.textContent = msg || ''; a.classList.toggle('bad', Boolean(bad));
  }

  function show(step) {
    for (const id of ['stepUpload', 'stepOptions', 'stepUpi', 'stepStatus']) $(id).hidden = id !== step;
  }

  // ── Printer status ──
  async function loadPrinter() {
    try {
      printer = await api(`/api/printers/${encodeURIComponent(printerId)}`);
    } catch (e) {
      $('printerName').textContent = 'Printer not found';
      $('statusPill').textContent = '—';
      alertBox(e.message, true);
      $('stepUpload').hidden = true;
      return false;
    }
    $('printerName').textContent = printer.name;
    $('printerLoc').textContent = printer.location || '';
    const pill = $('statusPill');
    pill.textContent = printer.ready ? 'Ready' : printer.online ? 'Needs attention' : 'Offline';
    pill.className = 'pill ' + (printer.ready ? 'ok' : 'bad');
    $('rates').textContent = `B&W ${rupees(printer.bwRate)}/page` + (printer.hasColor ? ` · Colour ${rupees(printer.colorRate)}/page` : '');
    if (!printer.hasColor) $('colorField').hidden = true;
    if (!printer.ready && $('stepStatus').hidden) {
      alertBox(printer.online
        ? 'The printer needs attention (paper or ink). You can upload, but payment opens once it is ready.'
        : 'The printer is offline right now. You can upload, but payment opens once it is back.');
    } else if ($('alert').textContent.startsWith('The printer')) {
      alertBox('');
    }
    return true;
  }

  // ── Step 1: upload ──
  function setFiles(list) {
    files = [...list].slice(0, 10);
    $('fileList').innerHTML = '';
    for (const f of files) {
      const row = document.createElement('div');
      const name = document.createElement('span'); name.textContent = f.name;
      const size = document.createElement('span'); size.textContent = (f.size / 1048576).toFixed(1) + ' MB';
      row.append(name, size); $('fileList').append(row);
    }
    $('uploadBtn').disabled = !files.length;
  }
  $('fileInput').addEventListener('change', (e) => setFiles(e.target.files));
  const drop = $('drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); setFiles(e.dataTransfer.files); });

  $('uploadBtn').addEventListener('click', async () => {
    const btn = $('uploadBtn');
    const totalMb = files.reduce((n, f) => n + f.size, 0) / 1048576;
    if (cfg.maxUploadMb && totalMb > cfg.maxUploadMb) {
      return alertBox(`Files are too large (${totalMb.toFixed(1)} MB). Up to ${cfg.maxUploadMb} MB in total — send fewer files at a time, or a smaller PDF.`, true);
    }
    btn.disabled = true; btn.textContent = 'Uploading…'; alertBox('');
    try {
      const fd = new FormData();
      files.forEach((f) => fd.append('files', f, f.name));
      job = (await api(`/api/printers/${encodeURIComponent(printerId)}/jobs`, { method: 'POST', body: fd })).job;
      $('docInfo').textContent = `${job.sourcePages} page${job.sourcePages > 1 ? 's' : ''} · ${job.fileNames}`;
      show('stepOptions');
      updateTotal();
    } catch (e) {
      alertBox(e.message, true);
    } finally {
      btn.disabled = !files.length; btn.textContent = 'Upload';
    }
  });

  // ── Step 2: options ──
  function countPages(spec, total) {
    if (pagesMode === 'all') return total;
    const set = new Set();
    for (const part of spec.split(',').map((x) => x.trim()).filter(Boolean)) {
      const m = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
      if (!m) return null;
      let a = +m[1], b = +(m[2] || m[1]); if (a > b) [a, b] = [b, a];
      if (a < 1 || b > total) return null;
      for (let i = a; i <= b; i++) set.add(i);
    }
    return set.size || null;
  }

  function updateTotal() {
    if (!job || !printer) return;
    const pages = countPages($('pagesInput').value, job.sourcePages);
    const rate = color ? printer.colorRate : printer.bwRate;
    $('copies').textContent = copies;
    if (pages == null) {
      $('totalValue').textContent = '—';
      $('totalDetail').textContent = `Pages must be between 1 and ${job.sourcePages}`;
      $('payBtn').disabled = true;
      return;
    }
    const amount = pages * copies * rate;
    $('totalValue').textContent = rupees(amount);
    $('totalDetail').textContent = `${pages} page${pages > 1 ? 's' : ''} × ${copies} cop${copies > 1 ? 'ies' : 'y'} × ${rupees(rate)}`;
    $('payBtn').disabled = false;
    $('payBtn').textContent = `Pay ${rupees(amount)}`;
  }

  document.querySelectorAll('[data-pages]').forEach((b) => b.addEventListener('click', () => {
    pagesMode = b.dataset.pages;
    document.querySelectorAll('[data-pages]').forEach((x) => x.classList.toggle('on', x === b));
    $('pagesInput').hidden = pagesMode !== 'custom';
    if (pagesMode === 'custom') $('pagesInput').focus();
    updateTotal();
  }));
  document.querySelectorAll('[data-color]').forEach((b) => b.addEventListener('click', () => {
    color = b.dataset.color === '1';
    document.querySelectorAll('[data-color]').forEach((x) => x.classList.toggle('on', x === b));
    updateTotal();
  }));
  $('pagesInput').addEventListener('input', updateTotal);
  $('copiesMinus').addEventListener('click', () => { copies = Math.max(1, copies - 1); updateTotal(); });
  $('copiesPlus').addEventListener('click', () => { copies = Math.min(printer?.maxCopies || 20, copies + 1); updateTotal(); });
  $('restartBtn').addEventListener('click', () => location.reload());

  // ── Step 3: pay ──
  function loadCheckout() {
    if (window.Razorpay) return Promise.resolve();
    return new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.onload = ok; s.onerror = () => fail(new Error('Payment page could not load. Check your internet and try again.'));
      document.head.append(s);
    });
  }

  $('payBtn').addEventListener('click', async () => {
    const btn = $('payBtn');
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Please wait…'; alertBox('');
    try {
      job = (await api(`/api/jobs/${job.id}/quote`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pages: pagesMode === 'all' ? 'all' : $('pagesInput').value, copies, color }),
      })).job;
      const order = await api(`/api/jobs/${job.id}/order`, { method: 'POST' });

      if (order.fake) {
        if (!confirm(`TEST MODE — no real money.\nSimulate a payment of ${rupees(order.amount)}?`)) throw new Error('Payment cancelled.');
        job = (await api(`/api/jobs/${job.id}/fake-pay`, { method: 'POST' })).job;
        return startStatus();
      }

      if (order.upi) return showUpi(order.upi);

      await loadCheckout();
      await new Promise((resolve, reject) => {
        const rz = new window.Razorpay({
          key: order.keyId, order_id: order.orderId, amount: order.amount, currency: 'INR',
          name: order.name, description: order.description,
          theme: { color: '#2563eb' },
          handler: async (resp) => {
            try {
              job = (await api(`/api/jobs/${job.id}/verify`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(resp),
              })).job;
              resolve();
            } catch (e) { reject(e); }
          },
          modal: { ondismiss: () => reject(new Error('Payment cancelled. You can try again.')) },
        });
        rz.on('payment.failed', (r) => reject(new Error(r?.error?.description || 'Payment failed. You can try again.')));
        rz.open();
      });
      startStatus();
    } catch (e) {
      alertBox(e.message, true);
      btn.disabled = false; btn.textContent = label;
    }
  });

  // ── Step 3b: direct UPI ──
  let upiTimer = null;
  function showUpi(u) {
    show('stepUpi'); alertBox('');
    $('upiAmount').textContent = '₹' + u.amountText;
    $('upiOpen').href = u.link;
    $('upiQr').innerHTML = u.qrSvg;
    $('upiName').textContent = u.name;
    $('upiVpa').textContent = u.vpa;
    $('upiRef').textContent = u.ref;
    try { localStorage.setItem(STORE, job.id); } catch {}

    clearInterval(upiTimer);
    const tick = () => {
      const left = Math.max(0, u.expiresAt - Date.now());
      const m = Math.floor(left / 60000), sec = Math.floor((left % 60000) / 1000);
      $('upiTimer').textContent = left > 0 ? `(${m}:${String(sec).padStart(2, '0')})` : '';
      if (!left) alertBox('Time is up. If you already paid, stay on this page: the payment is still being checked for a few more minutes.');
    };
    tick(); upiTimer = setInterval(tick, 1000);

    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        job = (await api(`/api/jobs/${job.id}`)).job;
        if (job.state !== 'awaiting_payment') { clearInterval(upiTimer); startStatus(); }
      } catch {}
    }, 2000);
  }

  // ── Step 4: live status ──
  const ICONS = {
    busy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>',
    ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    bad: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 7v6m0 4h.01"/></svg>',
  };
  const STATES = {
    paid: ['busy', 'Payment received', 'Sending to the printer…'],
    sent: ['busy', 'Printing', 'Your pages are coming out now.'],
    printing: ['busy', 'Printing', 'Your pages are coming out now.'],
    done: ['ok', 'Printed', 'Collect your pages from the printer.'],
    failed: ['bad', 'Could not print', 'A full refund has been started.'],
    refunded: ['bad', 'Could not print', 'A full refund has been sent.'],
    refund_owed: ['bad', 'Could not print', 'You will get your money back. Tell us your UPI ID below.'],
    refund_failed: ['bad', 'Could not print', 'Please show this screen at the counter for your refund.'],
    stuck: ['bad', 'Please check the printer', 'If nothing printed, show this screen at the counter.'],
  };

  function renderStatus() {
    const [kind, title, text] = STATES[job.state] || ['busy', 'Please wait', ''];
    $('stIcon').className = 'st-ico ' + kind;
    $('stIcon').innerHTML = ICONS[kind];
    $('stTitle').textContent = title;
    $('stText').textContent = text + (job.message && kind === 'bad' ? ` (${job.message})` : '');
    $('stMeta').textContent = `Order ${job.id} · ${job.printPages} page${job.printPages > 1 ? 's' : ''} × ${job.copies} · ${job.color ? 'Colour' : 'B&W'} · ${rupees(job.amount)}`;
    const owed = job.state === 'refund_owed';
    $('refundForm').hidden = !owed || job.refundRequested;
    if (owed && job.refundRequested) $('stText').textContent = 'Thanks. Your refund will be sent to your UPI ID soon. Keep this order number.';
    const final = kind !== 'busy';
    $('newBtn').hidden = !final;
    if (final) { clearInterval(pollTimer); pollTimer = null; try { localStorage.removeItem(STORE); } catch {} }
  }

  function startStatus() {
    show('stepStatus'); alertBox('');
    try { localStorage.setItem(STORE, job.id); } catch {}
    renderStatus();
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try { job = (await api(`/api/jobs/${job.id}`)).job; renderStatus(); } catch {}
    }, 2000);
  }
  $('newBtn').addEventListener('click', () => location.reload());
  $('refundForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      job = (await api(`/api/jobs/${job.id}/refund-to`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vpa: $('refundVpa').value }),
      })).job;
      alertBox(''); renderStatus();
    } catch (err) { alertBox(err.message, true); }
  });

  // ── Start ──
  (async () => {
    cfg = await api('/api/config').catch(() => ({}));
    if (cfg.paymentMode === 'razorpay') $('foot').textContent += ' Card and UPI details are handled by Razorpay.';
    if (cfg.shopName) { $('shopName').textContent = cfg.shopName; document.title = `${cfg.shopName} — Print`; }
    if (!(await loadPrinter())) return;
    setInterval(loadPrinter, 15000);
    // Came back after a refresh while a paid order was printing: show its status again.
    let saved = null;
    try { saved = localStorage.getItem(STORE); } catch {}
    if (saved) {
      try {
        job = (await api(`/api/jobs/${saved}`)).job;
        if (STATES[job.state]) return startStatus();
        if (job.state === 'awaiting_payment' && job.payMethod === 'upi') {
          return showUpi((await api(`/api/jobs/${job.id}/order`, { method: 'POST' })).upi);
        }
      } catch {}
    }
  })();
})();
