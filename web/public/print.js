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
  let lastPriceKey = '';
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
    // Prices changed in admin while this page was open: update the total being shown.
    const priceKey = JSON.stringify([printer.free, printer.bwRate, printer.colorRate, printer.idRate, printer.idColorRate, printer.photoRate, printer.paperSizes]);
    if (lastPriceKey && priceKey !== lastPriceKey && job && !$('stepOptions').hidden) requestQuote(0);
    lastPriceKey = priceKey;
    const pill = $('statusPill');
    pill.textContent = printer.ready ? 'Ready' : printer.online ? 'Needs attention' : 'Offline';
    pill.className = 'pill ' + (printer.ready ? 'ok' : 'bad');
    $('rates').textContent = printer.free ? 'Free printing · no payment needed' : `B&W ${rupees(printer.bwRate)}/page` + (printer.hasColor ? ` · Colour ${rupees(printer.colorRate)}/page` : '')
      + ` · ID card ${rupees(printer.hasColor ? printer.idColorRate : printer.idRate)} · Photos ${rupees(printer.photoRate)}/sheet`;
    if (!printer.hasColor) $('colorField').hidden = true;
    renderPapers();
    if (!printer.ready && $('stepStatus').hidden) {
      alertBox(printer.online
        ? 'The printer needs attention (paper or ink). You can upload, but payment opens once it is ready.'
        : 'The printer is offline right now. You can upload, but payment opens once it is back.');
    } else if ($('alert').textContent.startsWith('The printer')) {
      alertBox('');
    }
    return true;
  }

  // ── Step 1: files, camera, Drive link ──
  // Photos are made upright and smaller on the phone; camera shots open the crop & straighten editor.
  function renderFiles() {
    $('fileList').innerHTML = '';
    files.forEach((f, i) => {
      const row = document.createElement('div');
      const name = document.createElement('span'); name.className = 'f-name'; name.textContent = f.name;
      const act = document.createElement('span'); act.className = 'f-act';
      const size = document.createElement('span'); size.className = 'f-size'; size.textContent = (f.size / 1048576).toFixed(1) + ' MB';
      act.append(size);
      if (Scan.isImage(f)) {
        const crop = document.createElement('button'); crop.type = 'button'; crop.className = 'mini'; crop.textContent = 'Edit';
        crop.addEventListener('click', async () => {
          try { const out = await Scan.edit(f); if (out) { files[i] = out; renderFiles(); } } catch (e) { alertBox(e.message, true); }
        });
        act.append(crop);
      }
      const del = document.createElement('button'); del.type = 'button'; del.className = 'mini'; del.textContent = '✕';
      del.setAttribute('aria-label', `Remove ${f.name}`);
      del.addEventListener('click', () => { files.splice(i, 1); renderFiles(); });
      act.append(del);
      row.append(name, act); $('fileList').append(row);
    });
    $('uploadBtn').disabled = !files.length;
    $('uploadBtn').textContent = files.length ? `Upload ${files.length} file${files.length > 1 ? 's' : ''}` : 'Upload';
  }

  async function addFiles(list) {
    const incoming = [...list];
    if (!incoming.length) return;
    alertBox('');
    $('uploadBtn').disabled = true; $('uploadBtn').textContent = 'Preparing photos…';
    for (const f of incoming) {
      if (files.length >= 10) { alertBox('Up to 10 files at a time.', true); break; }
      try { files.push(await Scan.normalize(f)); } catch (e) { alertBox(e.message, true); }
    }
    renderFiles();
  }

  $('fileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
  $('camInput').addEventListener('change', async (e) => {
    const shot = e.target.files[0]; e.target.value = '';
    if (!shot) return;
    try {
      const out = await Scan.edit(shot, { autoDetect: true });
      if (out) {
        files.push(out); renderFiles();
        alertBox(files.length < 10 ? 'Added. Tap "Take photo" again for the next page or the back side.' : '');
      }
    } catch (err) { alertBox(err.message, true); }
  });
  const drop = $('drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); addFiles(e.dataTransfer.files); });

  function afterUpload(allImages, count) {
    opts.crops = {}; adjDoc = null; markAdjusted();
    $('docInfo').textContent = `${job.sourcePages} page${job.sourcePages > 1 ? 's' : ''} · ${job.fileNames}`;
    show('stepOptions'); alertBox('');
    // A single photo is most likely for passport photos; two photos most likely an ID card.
    if (allImages && count === 1) opts.mode = 'photo';
    else if (allImages && count === 2) opts.mode = 'idcard';
    setColor(opts.mode === 'idcard' || opts.mode === 'photo');
    renderMode();
    requestQuote(0);
  }

  $('uploadBtn').addEventListener('click', async () => {
    const btn = $('uploadBtn');
    const totalMb = files.reduce((n, f) => n + f.size, 0) / 1048576;
    if (cfg.maxUploadMb && totalMb > cfg.maxUploadMb) {
      $('linkBox').open = true;
      return alertBox(`Files are too large (${totalMb.toFixed(1)} MB, limit ${cfg.maxUploadMb} MB). Send fewer files at a time, or put a big PDF on Google Drive and paste its link below.`, true);
    }
    btn.disabled = true; btn.textContent = 'Uploading…'; alertBox('');
    try {
      const fd = new FormData();
      files.forEach((f) => fd.append('files', f, f.name));
      job = (await api(`/api/printers/${encodeURIComponent(printerId)}/jobs`, { method: 'POST', body: fd })).job;
      afterUpload(files.every(Scan.isImage), files.length);
    } catch (e) {
      alertBox(e.message, true);
    } finally {
      renderFiles();
    }
  });

  async function fromLink(url) {
    const btn = $('linkBtn');
    btn.disabled = true; btn.textContent = 'Getting file from Drive…'; alertBox('');
    try {
      job = (await api(`/api/printers/${encodeURIComponent(printerId)}/jobs-from-link`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
      })).job;
      afterUpload(false, 1);
    } catch (e) {
      alertBox(e.message, true);
    } finally { btn.disabled = false; btn.textContent = 'Get file from Drive'; }
  }
  $('linkBtn').addEventListener('click', () => {
    const url = $('linkInput').value.trim();
    if (!url) return $('linkInput').focus();
    fromLink(url);
  });
  const findDriveLink = (text) => (String(text || '').match(/https:\/\/(?:drive|docs)\.google\.com\/\S+/) || [])[0];

  // ── Step 2: print type, options, live preview ──
  const opts = { mode: 'document', perSheet: 4, cardsPerSheet: 1, sides: 'both', photoSize: 'passport', photoCount: 8, turns: [0, 0], paper: 'a4', fit: 'fit', orient: 'auto', crops: {} };
  const FIT_HINTS = {
    fit: '',
    fill: 'The page is enlarged to cover the whole sheet; anything that sticks out at the edges is cut off.',
    actual: 'Printed at its real size (100 %). Big pages are cropped, small ones get white space around them.',
  };
  const PHOTO_COUNTS = { passport: [4, 8, 12, 16, 25], stamp: [16, 32, 48, 80] };
  const HINTS = {
    document: '',
    small: 'Pages are shrunk to fit on one sheet — good for notes and long documents.',
    idcard: 'Upload the front and back: 2 photos, or a 2-page PDF. Printed at real card size (8.6 × 5.4 cm) with cut lines. Crop your photos to the card edges for the best result.',
    photo: 'Upload one clear photo with your face in the middle. It is cropped to the exact size, with cut lines.',
  };
  let quoteSeq = 0, quoteTimer = null, quoting = null, quoteOk = false;

  function pagesValue() { return pagesMode === 'all' ? 'all' : $('pagesInput').value; }

  function setOn(selector, el) { document.querySelectorAll(selector).forEach((x) => x.classList.toggle('on', x === el)); }

  function setColor(on) {
    color = Boolean(on && printer?.hasColor);
    document.querySelectorAll('[data-color]').forEach((x) => x.classList.toggle('on', (x.dataset.color === '1') === color));
  }

  /** Paper size chips, only when the printer offers more than one size. */
  function renderPapers() {
    const list = printer?.paperSizes || [];
    if (!list.some((x) => x.key === opts.paper)) opts.paper = list[0]?.key || 'a4';
    $('paperField').hidden = list.length < 2;
    const sig = list.map((x) => x.key).join();
    if ($('paperChips').dataset.sig === sig) return; // unchanged: keep the customer's choice
    $('paperChips').dataset.sig = sig;
    $('paperChips').innerHTML = list.map((x) => `<button type="button" data-v="${x.key}" class="${x.key === opts.paper ? 'on' : ''}">${x.label}${!printer.free && x.factor > 1 ? ` · ${x.factor}× price` : ''}</button>`).join('');
  }

  function renderPhotoCounts() {
    const list = PHOTO_COUNTS[opts.photoSize];
    if (!list.includes(opts.photoCount)) opts.photoCount = opts.photoSize === 'stamp' ? 32 : 8;
    $('photoCounts').innerHTML = list.map((n) => `<button type="button" data-v="${n}" class="${n === opts.photoCount ? 'on' : ''}">${n}</button>`).join('');
  }

  function renderMode() {
    const m = opts.mode;
    setOn('[data-mode]', document.querySelector(`[data-mode="${m}"]`));
    $('modeHint').textContent = HINTS[m] || (m === 'document' ? FIT_HINTS[opts.fit] : '');
    $('fitField').hidden = m !== 'document';
    $('smallField').hidden = m !== 'small';
    $('idField').hidden = m !== 'idcard';
    $('photoField').hidden = m !== 'photo';
    $('pagesLabel').textContent = m === 'idcard' ? (opts.sides === 'front' ? 'Which page is the front' : 'Which pages are the front and back') : m === 'photo' ? 'Which photo' : 'Pages';
    $('copiesLabel').textContent = m === 'idcard' || m === 'photo' ? 'Sheets' : 'Copies';
    const oneSide = !job || job.sourcePages < 2;
    $('sideChips').querySelectorAll('button').forEach((b) => {
      b.disabled = oneSide && b.dataset.v !== 'front';
      b.classList.toggle('on', b.dataset.v === (oneSide ? 'front' : opts.sides));
    });
    $('turnBack').hidden = oneSide || opts.sides === 'front';
    $('idField').querySelector('[data-group="cardsPerSheet"]').querySelectorAll('button').forEach((b) => {
      const n = b.dataset.v; b.textContent = `${n} ${(oneSide || opts.sides === 'front') ? (n === '1' ? 'card' : 'cards') : (n === '1' ? 'set' : 'sets')}`;
    });
    renderPhotoCounts();
  }

  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    opts.mode = b.dataset.mode;
    opts.turns = [0, 0];
    // ID cards and photos are usually wanted in colour.
    setColor(opts.mode === 'idcard' || opts.mode === 'photo');
    renderMode();
    requestQuote();
  }));

  // Chip groups: perSheet, cardsPerSheet, photoSize, photoCount
  document.querySelectorAll('.chips').forEach((g) => g.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const key = g.dataset.group;
    opts[key] = /^\d+$/.test(b.dataset.v) ? Number(b.dataset.v) : b.dataset.v;
    g.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    if (key === 'photoSize') renderPhotoCounts();
    if (key === 'fit' || key === 'sides') renderMode();
    requestQuote();
  }));

  document.querySelectorAll('[data-turn]').forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.turn);
    opts.turns[i] = (opts.turns[i] + 90) % 360;
    requestQuote();
  }));

  document.querySelectorAll('[data-pages]').forEach((b) => b.addEventListener('click', () => {
    pagesMode = b.dataset.pages;
    setOn('[data-pages]', b);
    $('pagesInput').hidden = pagesMode !== 'custom';
    if (pagesMode === 'custom') $('pagesInput').focus();
    requestQuote();
  }));
  document.querySelectorAll('[data-color]').forEach((b) => b.addEventListener('click', () => { setColor(b.dataset.color === '1'); requestQuote(); }));
  $('pagesInput').addEventListener('input', () => requestQuote(600));
  $('copiesMinus').addEventListener('click', () => { copies = Math.max(1, copies - 1); requestQuote(); });
  $('copiesPlus').addEventListener('click', () => { copies = Math.min(printer?.maxCopies || 20, copies + 1); requestQuote(); });
  $('restartBtn').addEventListener('click', () => location.reload());

  function quoteBody() {
    return { mode: opts.mode, pages: pagesValue(), copies, color, perSheet: opts.perSheet, cardsPerSheet: opts.cardsPerSheet, sides: opts.sides,
      photoSize: opts.photoSize, photoCount: opts.photoCount, turns: opts.turns, paper: opts.paper, fit: opts.fit, orient: opts.orient, crops: opts.crops };
  }

  /** Asks the server to lay out the sheet and price it; runs shortly after the last change. */
  function requestQuote(delay = 250) {
    $('copies').textContent = copies;
    quoteOk = false;
    $('payBtn').disabled = true;
    $('totalValue').textContent = '…';
    clearTimeout(quoteTimer);
    quoteTimer = setTimeout(runQuote, delay);
  }

  function runQuote() {
    const seq = ++quoteSeq;
    quoting = (async () => {
      try {
        const r = await api(`/api/jobs/${job.id}/quote`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(quoteBody()),
        });
        if (seq !== quoteSeq) return;
        job = r.job; quoteOk = true; alertBox('');
        const rate = job.amount / Math.max(1, job.sheets * job.copies);
        const sheets = `${job.sheets} sheet${job.sheets > 1 ? 's' : ''} × ${job.copies}`;
        $('totalValue').textContent = printer.free ? 'Free' : rupees(job.amount);
        $('totalDetail').textContent = printer.free ? sheets : `${sheets} × ${rupees(rate)}`;
        $('payBtn').disabled = false;
        $('payBtn').textContent = printer.free ? 'Print now' : cfg.testMode ? `Print free (test) · ${rupees(job.amount)}` : `Pay ${rupees(job.amount)}`;
        loadPreview(seq);
      } catch (e) {
        if (seq !== quoteSeq) return;
        $('totalValue').textContent = '—';
        $('totalDetail').textContent = e.message;
        $('pvMsg').textContent = e.message; $('pvMsg').hidden = false; $('pvCanvas').hidden = true; $('pvPrev').hidden = $('pvNext').hidden = true;
      }
    })();
    return quoting;
  }

  // ── Preview: draws the real print-ready PDF with pdf.js ──
  let pdfjsReady = null, pvDoc = null, pvPage = 1;
  function loadPdfJs() {
    if (pdfjsReady) return pdfjsReady;
    pdfjsReady = new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
      s.onload = () => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        ok(window.pdfjsLib);
      };
      s.onerror = () => { pdfjsReady = null; fail(new Error('Preview could not load')); };
      document.head.append(s);
    });
    return pdfjsReady;
  }

  async function loadPreview(seq) {
    $('pvMsg').textContent = 'Preparing preview…';
    try {
      const lib = await loadPdfJs();
      const data = await (await fetch(`/api/jobs/${job.id}/preview.pdf?v=${seq}`, { cache: 'no-store' })).arrayBuffer();
      if (seq !== quoteSeq) return;
      pvDoc = await lib.getDocument({ data }).promise;
      pvPage = Math.min(pvPage, pvDoc.numPages) || 1;
      await drawPreview();
    } catch (e) {
      $('pvMsg').textContent = 'Preview not available on this phone — the price above is still correct.';
      $('pvMsg').hidden = false; $('pvCanvas').hidden = true;
    }
  }

  async function drawPreview() {
    const page = await pvDoc.getPage(pvPage);
    const base = page.getViewport({ scale: 1 });
    const boxW = $('pvBox').clientWidth - 24;
    const cssW = Math.min(boxW, base.width > base.height ? boxW : boxW * 0.8);
    const scale = (cssW / base.width) * (window.devicePixelRatio || 1);
    const vp = page.getViewport({ scale });
    const cv = $('pvCanvas');
    cv.width = vp.width; cv.height = vp.height;
    cv.style.width = cssW + 'px';
    await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
    cv.hidden = false; $('pvMsg').hidden = true;
    $('pvInfo').textContent = `Sheet ${pvPage} of ${pvDoc.numPages}`;
    $('pvPrev').hidden = $('pvNext').hidden = pvDoc.numPages < 2;
    $('pvPrev').disabled = pvPage <= 1; $('pvNext').disabled = pvPage >= pvDoc.numPages;
  }
  // ── Adjust & crop: choose which part of each uploaded page prints ──
  const SHAPES = { card: 85.6 / 54, square: 1 };
  let adjDoc = null, adjJob = null, adj = null;

  function markAdjusted() {
    const n = Object.keys(opts.crops).length;
    $('adjBtn').classList.toggle('on', n > 0);
    $('adjBtn').textContent = n ? '✂ Edit crop' : '✂ Adjust & crop';
  }

  async function openAdjust() {
    if (!job) return;
    $('adjBtn').disabled = true;
    try {
      const lib = await loadPdfJs();
      if (!adjDoc || adjJob !== job.id) {
        const data = await (await fetch(`/api/jobs/${job.id}/source.pdf`)).arrayBuffer();
        adjDoc = await lib.getDocument({ data }).promise; adjJob = job.id;
      }
      const work = JSON.parse(JSON.stringify(opts.crops));
      const perPage = Object.keys(work).some((k) => k !== 'all');
      adj = { work, page: Math.max(0, Math.min(adjDoc.numPages - 1, pvPage - 1)), all: !perPage, shape: 'free', drag: null };
      $('adjAll').checked = adj.all;
      $('adjAll').closest('label').hidden = adjDoc.numPages < 2;
      setShapeChip('free');
      $('adjust').hidden = false; document.body.style.overflow = 'hidden';
      await drawAdjust();
    } catch (e) {
      alertBox('Adjust is not available on this phone right now.', true);
    } finally { $('adjBtn').disabled = false; }
  }

  const FULL = [0, 0, 1, 1];
  const keyOf = () => (adj.all ? 'all' : String(adj.page));
  const rectNow = () => (adj.all ? adj.work.all : adj.work[String(adj.page)] || adj.work.all) || FULL;
  const setRect = (r) => { adj.work[keyOf()] = r.map((n) => Math.min(1, Math.max(0, n))); };

  async function drawAdjust() {
    const page = await adjDoc.getPage(adj.page + 1);
    const base = page.getViewport({ scale: 1 });
    const stage = $('adjStage');
    const s = Math.min((stage.clientWidth - 40) / base.width, (stage.clientHeight - 40) / base.height);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const vp = page.getViewport({ scale: s * dpr });
    const cv = $('adjCanvas');
    cv.width = vp.width; cv.height = vp.height;
    adj.w = Math.round(base.width * s); adj.h = Math.round(base.height * s); adj.ratio = base.width / base.height;
    cv.style.width = adj.w + 'px'; cv.style.height = adj.h + 'px';
    const svg = $('adjSvg');
    svg.setAttribute('width', adj.w); svg.setAttribute('height', adj.h); svg.setAttribute('viewBox', `0 0 ${adj.w} ${adj.h}`);
    $('adjPage').textContent = `Page ${adj.page + 1} of ${adjDoc.numPages}`;
    $('adjPrev').disabled = adj.page <= 0; $('adjNext').disabled = adj.page >= adjDoc.numPages - 1;
    drawCrop();
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
  }

  function drawCrop() {
    const [x0, y0, x1, y1] = rectNow();
    const X0 = x0 * adj.w, Y0 = y0 * adj.h, X1 = x1 * adj.w, Y1 = y1 * adj.h;
    const pts = [[X0, Y0], [X1, Y0], [X1, Y1], [X0, Y1]];
    const thirds = [1, 2].map((k) => `<line x1="${X0 + (X1 - X0) * k / 3}" y1="${Y0}" x2="${X0 + (X1 - X0) * k / 3}" y2="${Y1}"/><line x1="${X0}" y1="${Y0 + (Y1 - Y0) * k / 3}" x2="${X1}" y2="${Y0 + (Y1 - Y0) * k / 3}"/>`).join('');
    $('adjSvg').innerHTML =
      `<path d="M0 0H${adj.w}V${adj.h}H0Z M${X0} ${Y0}H${X1}V${Y1}H${X0}Z" fill="rgba(15,23,42,.6)" fill-rule="evenodd"/>` +
      `<g stroke="rgba(255,255,255,.35)" stroke-width="1">${thirds}</g>` +
      `<rect x="${X0}" y="${Y0}" width="${X1 - X0}" height="${Y1 - Y0}" fill="none" stroke="#60a5fa" stroke-width="2"/>` +
      pts.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="12" fill="rgba(255,255,255,.35)" stroke="#fff" stroke-width="3" class="${adj.drag?.corner === i ? 'on' : ''}"/>`).join('');
  }

  /** Width/height of the chosen shape, as fractions of this page (null = free). */
  function shapeRatio() {
    if (adj.shape === 'free') return null;
    let r;
    if (adj.shape === 'sheet') {
      const p = PAPER_SIZE[opts.paper] || PAPER_SIZE.a4;
      const [x0, y0, x1, y1] = rectNow();
      const landscape = (x1 - x0) * adj.w > (y1 - y0) * adj.h;
      r = landscape ? p[1] / p[0] : p[0] / p[1];
    } else r = SHAPES[adj.shape];
    return r / adj.ratio; // in fraction units: dx / dy
  }
  const PAPER_SIZE = { a4: [210, 297], a3: [297, 420], a5: [148, 210], letter: [216, 279], legal: [216, 356] };

  /** Biggest box of the chosen shape, centred on the current one. */
  function applyShape() {
    const k = shapeRatio();
    if (!k) return;
    const [x0, y0, x1, y1] = rectNow();
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    let w = x1 - x0, h = w / k;
    if (h > y1 - y0) { h = y1 - y0; w = h * k; }
    if (w > 1) { w = 1; h = w / k; } if (h > 1) { h = 1; w = h * k; }
    const nx = Math.min(1 - w, Math.max(0, cx - w / 2)), ny = Math.min(1 - h, Math.max(0, cy - h / 2));
    setRect([nx, ny, nx + w, ny + h]);
  }

  function setShapeChip(shape) {
    adj.shape = shape;
    $('adjShape').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.shape === shape));
  }

  function adjPoint(e) {
    const r = $('adjSvg').getBoundingClientRect();
    return [(e.clientX - r.left) / adj.w, (e.clientY - r.top) / adj.h];
  }
  $('adjStage').addEventListener('pointerdown', (e) => {
    if (!adj) return;
    const [u, v] = adjPoint(e);
    const [x0, y0, x1, y1] = rectNow();
    const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    let corner = -1, best = 36;
    corners.forEach(([cx, cy], i) => { const d = Math.hypot((cx - u) * adj.w, (cy - v) * adj.h); if (d < best) { best = d; corner = i; } });
    if (corner >= 0) adj.drag = { corner };
    else if (u > x0 && u < x1 && v > y0 && v < y1) adj.drag = { move: true, start: [u, v], rect: [x0, y0, x1, y1] };
    else return;
    $('adjStage').setPointerCapture(e.pointerId); e.preventDefault(); drawCrop();
  });
  $('adjStage').addEventListener('pointermove', (e) => {
    if (!adj?.drag) return;
    const [u, v] = adjPoint(e).map((n) => Math.min(1, Math.max(0, n)));
    const MIN = 0.05;
    if (adj.drag.move) {
      const [a, b, c, d] = adj.drag.rect;
      const dx = Math.min(1 - c, Math.max(-a, u - adj.drag.start[0])), dy = Math.min(1 - d, Math.max(-b, v - adj.drag.start[1]));
      setRect([a + dx, b + dy, c + dx, d + dy]);
    } else {
      let [x0, y0, x1, y1] = rectNow();
      const i = adj.drag.corner;
      if (i === 0 || i === 3) x0 = Math.min(u, x1 - MIN); else x1 = Math.max(u, x0 + MIN);
      if (i === 0 || i === 1) y0 = Math.min(v, y1 - MIN); else y1 = Math.max(v, y0 + MIN);
      const k = shapeRatio();
      if (k) { // keep the shape: the height follows the width, from the fixed opposite corner
        const h = (x1 - x0) / k;
        if (i === 0 || i === 1) y0 = Math.max(0, y1 - h); else y1 = Math.min(1, y0 + h);
      }
      setRect([x0, y0, x1, y1]);
    }
    drawCrop();
  });
  const adjEnd = () => { if (adj?.drag) { adj.drag = null; drawCrop(); } };
  $('adjStage').addEventListener('pointerup', adjEnd);
  $('adjStage').addEventListener('pointercancel', adjEnd);

  $('adjShape').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    setShapeChip(b.dataset.shape); applyShape(); drawCrop();
  });
  $('adjReset').addEventListener('click', () => { setShapeChip('free'); setRect(FULL); drawCrop(); });
  $('adjAll').addEventListener('change', () => {
    const cur = rectNow();
    adj.all = $('adjAll').checked;
    if (adj.all) { adj.work = { all: cur }; } else { adj.work[String(adj.page)] = cur; }
    drawCrop();
  });
  $('adjPrev').addEventListener('click', () => { if (adj.page > 0) { adj.page--; drawAdjust(); } });
  $('adjNext').addEventListener('click', () => { if (adj.page < adjDoc.numPages - 1) { adj.page++; drawAdjust(); } });
  const closeAdjust = () => { $('adjust').hidden = true; document.body.style.overflow = ''; adj = null; };
  $('adjCancel').addEventListener('click', closeAdjust);
  $('adjDone').addEventListener('click', () => {
    const isFull = (r) => r[0] < 0.002 && r[1] < 0.002 && r[2] > 0.998 && r[3] > 0.998;
    opts.crops = Object.fromEntries(Object.entries(adj.work).filter(([, r]) => r && !isFull(r))
      .map(([k, r]) => [k, r.map((n) => Math.round(n * 10000) / 10000)]));
    closeAdjust(); markAdjusted(); requestQuote(0);
  });
  $('adjBtn').addEventListener('click', openAdjust);
  window.addEventListener('resize', () => { if (adj) drawAdjust(); });

  $('pvPrev').addEventListener('click', () => { if (pvPage > 1) { pvPage--; drawPreview(); } });
  $('pvNext').addEventListener('click', () => { if (pvDoc && pvPage < pvDoc.numPages) { pvPage++; drawPreview(); } });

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
      // Make sure the price shown is the one for the latest options.
      clearTimeout(quoteTimer);
      if (!quoteOk) await runQuote();
      else await quoting;
      if (!quoteOk) throw new Error($('totalDetail').textContent || 'Please check the options.');
      const method = document.querySelector('input[name="paym"]:checked')?.value || '';
      const order = await startOrder($('payMethods').hidden ? '' : method);
      if (order.free) { job = order.job; return startStatus(); }

      if (order.fake) {
        if (!confirm(`TEST MODE — no payment needed.\nPrint this order (${rupees(order.amount)}) for free?`)) throw new Error('Cancelled.');
        job = (await api(`/api/jobs/${job.id}/fake-pay`, { method: 'POST' })).job;
        return startStatus();
      }

      if (order.upi) return showUpi(order.upi);
      await razorpayCheckout(order);
      startStatus();
    } catch (e) {
      alertBox(e.message, true);
      btn.disabled = false; btn.textContent = label;
      if (/^Prices were just updated/.test(e.message)) requestQuote(0); // show the new total and preview
    }
  });

  const startOrder = (method) => api(`/api/jobs/${job.id}/order`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(method ? { method } : {}),
  });

  /** Opens Razorpay Checkout; resolves once the server has verified the payment. */
  async function razorpayCheckout(order) {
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
  }

  // On the UPI screen: switch to Razorpay (card, net banking, other UPI) for the same order.
  $('upiSwitch').addEventListener('click', async () => {
    const b = $('upiSwitch');
    b.disabled = true; alertBox('');
    try {
      const order = await startOrder('razorpay');
      clearInterval(pollTimer); clearInterval(upiTimer);
      await razorpayCheckout(order);
      startStatus();
    } catch (e) {
      alertBox(e.message, true);
      // Back to the UPI screen, still watching for a UPI payment.
      try { showUpi((await startOrder('upi')).upi); } catch {}
    } finally { b.disabled = false; }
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
    $('upiSwitch').hidden = !(cfg.paymentMethods || []).includes('razorpay') || cfg.testMode;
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
    rejected: ['bad', 'Payment not confirmed', 'The shop did not receive this payment. If money left your account, show this screen and your UPI receipt at the counter.'],
    expired: ['bad', 'Payment not confirmed', 'The shop did not receive this payment. If money left your account, show this screen and your UPI receipt at the counter.'],
  };

  function renderStatus() {
    let [kind, title, text] = STATES[job.state] || ['busy', 'Please wait', ''];
    if (job.payMethod === 'free') {
      if (job.state === 'paid') title = 'Sent';
      if (kind === 'bad' && job.state !== 'stuck') text = 'Please try again, or ask at the counter.';
    }
    $('stIcon').className = 'st-ico ' + kind;
    $('stIcon').innerHTML = ICONS[kind];
    $('stTitle').textContent = title;
    $('stText').textContent = text + (job.message && kind === 'bad' && !['expired', 'rejected'].includes(job.state) ? ` (${job.message})` : '');
    const TYPE = { document: '', small: 'Small print · ', idcard: 'ID card · ', photo: 'Photos · ' }[job.mode] || '';
    const paper = (job.options?.paper && job.options.paper !== 'a4') ? `${job.options.paper.toUpperCase()} · ` : '';
    $('stMeta').textContent = `Order ${job.id} · ${TYPE}${paper}${job.sheets} sheet${job.sheets > 1 ? 's' : ''} × ${job.copies} · ${job.color ? 'Colour' : 'B&W'} · ${job.payMethod === 'free' ? 'Free' : rupees(job.amount)}`;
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

  // ── Installable app: "Share → Print" from WhatsApp and other apps (Android Chrome) ──
  let installEvent = null;
  function setupApp() {
    const m = document.createElement('link');
    m.rel = 'manifest'; m.href = `/p/${encodeURIComponent(printerId)}/manifest.webmanifest`;
    document.head.append(m);
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault(); installEvent = e;
      $('installBox').hidden = false;
    });
    window.addEventListener('appinstalled', () => { $('installBox').hidden = true; });
  }
  $('installBtn').addEventListener('click', async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice.catch(() => {});
    installEvent = null; $('installBox').hidden = true;
  });

  /** Picks up files the service worker saved from a share. Returns a Drive link if one was shared as text. */
  async function takeShared() {
    if (!('caches' in window)) return null;
    try {
      const cache = await caches.open('qrprint-share');
      const meta = await (await cache.match('/__share/meta'))?.json();
      if (!meta) return null;
      const list = [];
      for (let i = 0; i < meta.count; i++) {
        const r = await cache.match(`/__share/${i}`);
        if (!r) continue;
        const blob = await r.blob();
        list.push(new File([blob], decodeURIComponent(r.headers.get('X-Name') || `file-${i + 1}`), { type: blob.type }));
      }
      for (const k of await cache.keys()) await cache.delete(k);
      if (Date.now() - meta.at > 10 * 60_000) return null; // an old share left behind
      await addFiles(list);
      if (list.length) alertBox('Shared file added. Check it, then tap Upload.');
      return findDriveLink(meta.text);
    } catch { return null; }
  }

  // ── Light / dark switch: Auto (phone setting) → Dark → Light ──
  const THEME_ICONS = {
    auto: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/></svg>',
    dark: '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>',
    light: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  };
  const THEME_NAMES = { auto: 'Auto', dark: 'Dark', light: 'Light' };
  function drawThemeBtn() {
    const pick = document.documentElement.dataset.themePick || 'auto';
    $('themeBtn').innerHTML = THEME_ICONS[pick] + THEME_NAMES[pick];
    $('themeBtn').title = `Theme: ${THEME_NAMES[pick]}`;
  }
  $('themeBtn').addEventListener('click', () => {
    const order = ['auto', 'dark', 'light'];
    const next = order[(order.indexOf(document.documentElement.dataset.themePick || 'auto') + 1) % 3];
    try { localStorage.setItem('qp-theme', next); } catch {}
    window.qpTheme?.(); drawThemeBtn();
  });
  drawThemeBtn();

  (async () => {
    cfg = await api('/api/config').catch(() => ({}));
    const methods = cfg.paymentMethods || [];
    if (methods.includes('razorpay') && !cfg.testMode) $('foot').textContent += ' Card and bank details are handled by Razorpay.';
    // Both methods on: let the customer choose. UPI first (no gateway fee for the shop).
    $('payMethods').hidden = !(methods.length > 1) || cfg.testMode;
    $('testBar').hidden = !cfg.testMode;
    if (cfg.shopName) { $('shopName').textContent = cfg.shopName; document.title = `${cfg.shopName} — Print`; }
    if (!(await loadPrinter())) return;
    setInterval(loadPrinter, 15000);
    if (printer.free) { $('foot').textContent = 'Free printing. Files are deleted as soon as they print.'; $('payMethods').hidden = true; }
    setupApp();

    // Opened from "Share → Print" (WhatsApp, Gallery, Files…) or a server-side share.
    const qs = new URLSearchParams(location.search);
    if (qs.has('shared') || qs.has('share') || qs.has('job')) history.replaceState(null, '', location.pathname);
    if (qs.get('share') === 'failed') alertBox('The shared file could not be opened. Choose it here instead.', true);
    if (qs.has('shared')) {
      const link = await takeShared();
      if (link && !files.length) { $('linkBox').open = true; $('linkInput').value = link; return fromLink(link); }
    }
    if (qs.get('job')) {
      try {
        job = (await api(`/api/jobs/${encodeURIComponent(qs.get('job'))}`)).job;
        if (job.state === 'uploaded' || job.state === 'quoted') return afterUpload(false, 1);
      } catch {}
    }
    // Came back after a refresh while a paid order was printing: show its status again.
    let saved = null;
    try { saved = localStorage.getItem(STORE); } catch {}
    if (saved) {
      try {
        job = (await api(`/api/jobs/${saved}`)).job;
        if (STATES[job.state]) return startStatus();
        if (job.state === 'awaiting_payment' && job.payMethod === 'upi') {
          return showUpi((await startOrder('upi')).upi);
        }
      } catch {}
    }
  })();
})();
