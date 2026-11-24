// Photo tools for the customer page, all on the phone (nothing extra is uploaded):
//  - Scan.normalize(file): any photo → upright JPEG of sensible size (fixes sideways photos and
//    big 12 MP camera files that would be too large to upload).
//  - Scan.edit(file, { autoDetect }): full-screen editor to crop and straighten a page or card:
//    drag 4 corners (found automatically when possible), rotate, and 5 filters (Original, Enhanced, Clean, Grey, B&W).
window.Scan = (() => {
  const $ = (id) => document.getElementById(id);
  const MAX_SIDE = 3000;   // longest side of an uploaded photo
  const EDIT_SIDE = 2600;  // working size inside the editor
  const OUT_SIDE = 2400;   // longest side of a straightened page

  const isImage = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|heic|heif|webp|gif|bmp)$/i.test(f.name || '');
  const baseName = (n) => String(n || 'photo').replace(/\.[^.]+$/, '');

  async function decode(file) {
    if ('createImageBitmap' in window) {
      try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch {}
    }
    return new Promise((ok, fail) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { ok(img); setTimeout(() => URL.revokeObjectURL(url), 2000); };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        fail(new Error(`"${file.name}" can't be opened on this phone${/hei[cf]/i.test(file.type + file.name) ? ' (HEIC photo)' : ''}. Use "Take photo" above, or send it as JPG.`));
      };
      img.src = url;
    });
  }
  const dims = (img) => [img.naturalWidth || img.width, img.naturalHeight || img.height];

  function toCanvas(img, maxSide) {
    const [w, h] = dims(img);
    const s = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); // transparent PNGs print on white
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  }

  const toFile = (canvas, name) => new Promise((ok, fail) => canvas.toBlob(
    (b) => (b ? ok(new File([b], `${baseName(name)}.jpg`, { type: 'image/jpeg' })) : fail(new Error('Could not save the photo.'))),
    'image/jpeg', 0.9));

  /** PDFs pass through. Small PNGs (screenshots) stay sharp. Everything else becomes an upright JPEG. */
  async function normalize(file) {
    if (!isImage(file)) return file;
    if (file.type === 'image/png' && file.size < 2.5 * 1048576) return file;
    // JPEGs are always re-saved: that bakes in the camera's rotation tag.
    return toFile(toCanvas(await decode(file), MAX_SIDE), file.name);
  }

  // ── Page / card detection ──
  // Several guesses are made and the most page-like one wins:
  //  1. edges (colour + brightness) that close around an object — works on light tables too,
  //  2. the largest bright area (white paper on a darker table).
  // Each guess becomes a 4-sided shape whose sides are fitted to the straight parts of the outline,
  // so rounded card corners and fingers on the edge don't pull the corners in.
  const DETECT_SIDE = 360;

  function detect(canvas) {
    const s = Math.min(1, DETECT_SIDE / Math.max(canvas.width, canvas.height));
    const w = Math.max(8, Math.round(canvas.width * s)), h = Math.max(8, Math.round(canvas.height * s));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.filter = 'blur(1px)';
    ctx.drawImage(canvas, 0, 0, w, h);
    const q = detectRGBA(ctx.getImageData(0, 0, w, h).data, w, h);
    if (!q) return null;
    const kx = canvas.width / w, ky = canvas.height / h;
    return q.map(([x, y]) => [Math.min(canvas.width, Math.max(0, x * kx)), Math.min(canvas.height, Math.max(0, y * ky))]);
  }

  function detectRGBA(d, w, h) {
    const N = w * h;
    const g = new Float32Array(N);
    for (let i = 0; i < N; i++) g[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;

    // Edge strength: the strongest Sobel response of R, G or B, so colour-only borders count.
    const mag = new Float32Array(N);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let m = 0;
        for (let k = 0; k < 3; k++) {
          const at = (xx, yy) => d[(yy * w + xx) * 4 + k];
          const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
          const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
          const v = gx * gx + gy * gy; if (v > m) m = v;
        }
        mag[y * w + x] = Math.sqrt(m);
      }
    }
    const sorted = Float32Array.from(mag).sort();
    const pctOf = (p) => sorted[Math.min(N - 1, Math.floor(N * p))];

    const masks = [];
    for (const p of [0.85, 0.9, 0.95, 0.98]) {
      const t = Math.max(48, pctOf(p));
      let edge = new Uint8Array(N);
      for (let i = 0; i < N; i++) edge[i] = mag[i] > t ? 1 : 0;
      for (const r of [1, 2]) {
        const closed = dilate(edge, w, h, r);
        masks.push(erode(enclosed(closed, w, h), w, h, r));
      }
    }
    // Bright paper on a darker background (Otsu threshold).
    const th = otsu(g);
    const bright = new Uint8Array(N);
    for (let i = 0; i < N; i++) bright[i] = g[i] > th ? 1 : 0;
    masks.push(bright);

    const cands = [];
    const R = Math.round(Math.min(w, h) * 0.11); // trims fingers and other things poking into the shape
    for (const m of masks) {
      const comp = largestComponent(m, w, h);
      if (!comp) continue;
      const filled = fillHoles(comp.mask, w, h);
      const cand = quadFromMask(filled, w, h);
      if (cand) cands.push(cand);
      const opened = largestComponent(boxDilate(boxErode(filled, w, h, R), w, h, R), w, h);
      const cand2 = opened && quadFromMask(opened.mask, w, h, filled);
      if (cand2) cands.push(cand2);
    }
    // A real page or card has a visible edge along its sides; a shape drawn through plain table doesn't.
    const strong = Math.max(30, pctOf(0.9));
    const support = (quad) => {
      let hit = 0, total = 0;
      for (let sd = 0; sd < 4; sd++) {
        const a = quad[sd], b = quad[(sd + 1) % 4];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
        for (let k = 1; k < 40; k++) {
          const t = 0.1 + 0.8 * k / 40;
          const x0 = a[0] + (b[0] - a[0]) * t, y0 = a[1] + (b[1] - a[1]) * t;
          let m = 0;
          for (let o = -3; o <= 3; o++) {
            const x = Math.round(x0 + nx * o), y = Math.round(y0 + ny * o);
            if (x > 0 && y > 0 && x < w - 1 && y < h - 1 && mag[y * w + x] > m) m = mag[y * w + x];
          }
          total++; if (m > strong) hit++;
        }
      }
      return hit / total;
    };
    for (const c of cands) c.score *= Math.pow(support(c.quad), 2);
    // A shape that several methods agree on is more trustworthy than one lucky high score.
    const tol = Math.hypot(w, h) * 0.025;
    const same = (a, b) => a.quad.every((p, i) => Math.hypot(p[0] - b.quad[i][0], p[1] - b.quad[i][1]) < tol);
    // Near-identical results (e.g. two edge settings finding the same outline) count once.
    const uniq = [];
    for (const c of cands.sort((a, b) => b.score - a.score)) {
      if (!uniq.some((u) => u.quad.every((p, i) => Math.hypot(p[0] - c.quad[i][0], p[1] - c.quad[i][1]) < 2))) uniq.push(c);
    }
    let best = null, bestV = 0;
    for (const c of uniq) {
      const agree = uniq.filter((o) => o !== c && same(c, o)).length;
      const v = c.score * (1 + 0.35 * Math.min(agree, 4));
      if (c.score > 0.15 && v > bestV) { bestV = v; best = c; }
    }
    return best ? best.quad : null;
  }

  function otsu(g) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < g.length; i++) hist[g[i] | 0]++;
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, th = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = g.length - wB; if (!wF) break;
      sumB += t * hist[t];
      const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2;
      if (between > best) { best = between; th = t; }
    }
    return th;
  }

  function dilate(m, w, h, r) {
    let a = m;
    for (let k = 0; k < r; k++) {
      const o = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x;
        o[i] = a[i] || (x > 0 && a[i - 1]) || (x < w - 1 && a[i + 1]) || (y > 0 && a[i - w]) || (y < h - 1 && a[i + w]) ? 1 : 0;
      }
      a = o;
    }
    return a;
  }
  function erode(m, w, h, r) {
    let a = m;
    for (let k = 0; k < r; k++) {
      const o = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x;
        o[i] = a[i] && (x === 0 || a[i - 1]) && (x === w - 1 || a[i + 1]) && (y === 0 || a[i - w]) && (y === h - 1 || a[i + w]) ? 1 : 0;
      }
      a = o;
    }
    return a;
  }

  // Square-window erosion / dilation with prefix sums, so the window size doesn't slow it down.
  function boxPass(m, w, h, r, keepIfAll) {
    const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    const pre = new Int32Array(Math.max(w, h) + 1);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) pre[x + 1] = pre[x] + m[row + x];
      for (let x = 0; x < w; x++) {
        const lo = x - r < 0 ? 0 : x - r, hi = x + r + 1 > w ? w : x + r + 1, c = pre[hi] - pre[lo];
        tmp[row + x] = keepIfAll ? (c === hi - lo ? 1 : 0) : (c > 0 ? 1 : 0);
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) pre[y + 1] = pre[y] + tmp[y * w + x];
      for (let y = 0; y < h; y++) {
        const lo = y - r < 0 ? 0 : y - r, hi = y + r + 1 > h ? h : y + r + 1, c = pre[hi] - pre[lo];
        out[y * w + x] = keepIfAll ? (c === hi - lo ? 1 : 0) : (c > 0 ? 1 : 0);
      }
    }
    return out;
  }
  const boxErode = (m, w, h, r) => boxPass(m, w, h, r, true);
  const boxDilate = (m, w, h, r) => boxPass(m, w, h, r, false);

  /** Pixels that can't be reached from the photo's border without crossing a wall pixel. */
  function enclosed(wall, w, h) {
    const N = w * h, out = new Uint8Array(N).fill(1), stack = new Int32Array(N);
    let top = 0;
    const push = (i) => { if (out[i] && !wall[i]) { out[i] = 0; stack[top++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (top) {
      const i = stack[--top], x = i % w;
      if (x > 0) push(i - 1); if (x < w - 1) push(i + 1);
      if (i >= w) push(i - w); if (i < N - w) push(i + w);
    }
    return out;
  }
  const fillHoles = (m, w, h) => enclosed(m, w, h);

  function largestComponent(m, w, h) {
    const N = w * h, seen = new Uint8Array(N), stack = new Int32Array(N);
    let best = null, bestN = 0;
    for (let s = 0; s < N; s++) {
      if (!m[s] || seen[s]) continue;
      const pix = []; let top = 0; stack[top++] = s; seen[s] = 1;
      while (top) {
        const i = stack[--top]; pix.push(i); const x = i % w;
        if (x > 0 && m[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; stack[top++] = i - 1; }
        if (x < w - 1 && m[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; stack[top++] = i + 1; }
        if (i >= w && m[i - w] && !seen[i - w]) { seen[i - w] = 1; stack[top++] = i - w; }
        if (i < N - w && m[i + w] && !seen[i + w]) { seen[i + w] = 1; stack[top++] = i + w; }
      }
      if (pix.length > bestN) { bestN = pix.length; best = pix; }
    }
    if (!best || bestN < N * 0.04) return null;
    const mask = new Uint8Array(N); for (const i of best) mask[i] = 1;
    return { mask, n: bestN };
  }

  function hull(pts) { // monotone chain, counter-clockwise in maths axes
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
    for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
    return lo.slice(0, -1).concat(up.slice(0, -1));
  }
  const polyArea = (q) => { let a = 0; for (let i = 0; i < q.length; i++) { const p = q[i], r = q[(i + 1) % q.length]; a += p[0] * r[1] - r[0] * p[1]; } return a / 2; };

  /** Biggest 4-corner shape inside the hull, then each side refitted to the outline. */
  const outline = (m, w, h) => {
    const pts = [];
    for (let i = 0; i < w * h; i++) {
      if (!m[i]) continue;
      const x = i % w, y = (i / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !m[i - 1] || !m[i + 1] || !m[i - w] || !m[i + w]) pts.push([x + 0.5, y + 0.5]);
    }
    return pts;
  };

  /** fitMask: the untrimmed shape whose straight sides the corners are fitted to (defaults to mask). */
  function quadFromMask(mask, w, h, fitMask) {
    const N = w * h; let area = 0;
    for (let i = 0; i < N; i++) area += mask[i];
    const edge = outline(mask, w, h);
    const fitPts = fitMask ? outline(fitMask, w, h) : edge;
    if (area < N * 0.04 || edge.length < 20) return null;
    let H = hull(edge.slice());
    if (H.length < 4) return null;
    if (H.length > 90) { const step = H.length / 90; H = Array.from({ length: 90 }, (_, k) => H[Math.floor(k * step)]); }
    const n = H.length, tri = (a, b, c) => Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
    let bestA = 0, bi = null;
    for (let i = 0; i < n; i++) for (let k = i + 2; k < n; k++) {
      let ja = 0, jb = -1, la = 0, lb = -1;
      for (let j = i + 1; j < k; j++) { const t = tri(H[i], H[j], H[k]); if (t > ja) { ja = t; jb = j; } }
      for (let l = k + 1; l < n + i; l++) { const t = tri(H[k], H[l % n], H[i]); if (t > la) { la = t; lb = l % n; } }
      if (jb >= 0 && lb >= 0 && ja + la > bestA) { bestA = ja + la; bi = [i, jb, k, lb]; }
    }
    if (!bi) return null;
    let quad = bi.map((i) => H[i]);
    quad = refine(quad, fitPts, w, h, 0.07) || quad;
    quad = refine(quad, fitPts, w, h, 0.02) || quad;

    // Order: top-left, top-right, bottom-right, bottom-left (clockwise on screen).
    if (polyArea(quad) < 0) quad.reverse();
    let start = 0; quad.forEach((p, i) => { if (p[0] + p[1] < quad[start][0] + quad[start][1]) start = i; });
    quad = quad.slice(start).concat(quad.slice(0, start));

    const qa = Math.abs(polyArea(quad)), share = qa / N;
    if (share < 0.06 || share > 0.985) return null;
    for (let i = 0; i < 4; i++) { // every corner roughly square-ish (perspective allowed)
      const a = quad[(i + 3) % 4], b = quad[i], c = quad[(i + 1) % 4];
      const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
      if (Math.abs(cos) > 0.62) return null; // outside ~52°–128°
    }
    const fit = Math.min(area / qa, qa / area);
    // Corners hugging the photo's edge usually mean "the whole photo", not a page.
    const mx = w * 0.04, my = h * 0.04;
    const onBorder = quad.filter(([x, y]) => x < mx || y < my || x > w - mx || y > h - my).length;
    if (onBorder >= 3) return null;
    const score = Math.pow(fit, 8) * Math.sqrt(share) * (onBorder === 2 ? 0.35 : 1);
    return { quad, score };
  }

  /** Fits a straight line to the outline points along each side and intersects neighbouring sides. */
  function refine(quad, pts, w, h, tolShare) {
    const lines = [];
    for (let s = 0; s < 4; s++) {
      const a = quad[s], b = quad[(s + 1) % 4];
      const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len, tol = Math.max(2, len * tolShare);
      const near = [];
      for (const p of pts) {
        const t = ((p[0] - a[0]) * ux + (p[1] - a[1]) * uy) / len;
        if (t < 0.18 || t > 0.82) continue; // skip the corners (rounded on cards)
        if (Math.abs((p[0] - a[0]) * uy - (p[1] - a[1]) * ux) <= tol) near.push(p);
      }
      if (near.length < 6) { lines.push({ p: a, u: [ux, uy] }); continue; }
      let mx = 0, my = 0; for (const p of near) { mx += p[0]; my += p[1]; } mx /= near.length; my /= near.length;
      let sxx = 0, sxy = 0, syy = 0;
      for (const p of near) { const X = p[0] - mx, Y = p[1] - my; sxx += X * X; sxy += X * Y; syy += Y * Y; }
      const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      lines.push({ p: [mx, my], u: [Math.cos(ang), Math.sin(ang)] });
    }
    const out = [];
    for (let s = 0; s < 4; s++) {
      const L1 = lines[(s + 3) % 4], L2 = lines[s];
      const den = L1.u[0] * L2.u[1] - L1.u[1] * L2.u[0];
      if (Math.abs(den) < 0.2) return null;
      const t = ((L2.p[0] - L1.p[0]) * L2.u[1] - (L2.p[1] - L1.p[1]) * L2.u[0]) / den;
      const x = L1.p[0] + t * L1.u[0], y = L1.p[1] + t * L1.u[1];
      if (x < -w * 0.03 || y < -h * 0.03 || x > w * 1.03 || y > h * 1.03) return null;
      if (Math.hypot(x - quad[s][0], y - quad[s][1]) > Math.max(w, h) * 0.08) return null;
      out.push([Math.min(w, Math.max(0, x)), Math.min(h, Math.max(0, y))]);
    }
    return out;
  }

  // ── Perspective straightening ──
  function solve(A, bv) { // Gaussian elimination, 8×8
    const n = bv.length;
    for (let i = 0; i < n; i++) {
      let m = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[m][i])) m = r;
      [A[i], A[m]] = [A[m], A[i]]; [bv[i], bv[m]] = [bv[m], bv[i]];
      for (let r = i + 1; r < n; r++) {
        const f = A[r][i] / A[i][i];
        for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
        bv[r] -= f * bv[i];
      }
    }
    const x = Array(n).fill(0);
    for (let i = n - 1; i >= 0; i--) { let s = bv[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
    return x;
  }

  function warp(src, q) {
    const dist = (p, r) => Math.hypot(p[0] - r[0], p[1] - r[1]);
    let W = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), H = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
    const s = Math.min(1, OUT_SIDE / Math.max(W, H));
    W = Math.max(1, Math.round(W * s)); H = Math.max(1, Math.round(H * s));
    const dst = [[0, 0], [W, 0], [W, H], [0, H]];
    const A = [], bv = [];
    for (let i = 0; i < 4; i++) {
      const [u, v] = dst[i], [x, y] = q[i];
      A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); bv.push(x);
      A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); bv.push(y);
    }
    const [a, b, c, d, e, f, g, h] = solve(A, bv);
    const sw = src.width, sh = src.height;
    const sd = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
    const out = document.createElement('canvas'); out.width = W; out.height = H;
    const octx = out.getContext('2d');
    const img = octx.createImageData(W, H); const od = img.data;
    for (let v = 0; v < H; v++) {
      for (let u = 0; u < W; u++) {
        const z = g * u + h * v + 1;
        let x = (a * u + b * v + c) / z, y = (d * u + e * v + f) / z;
        x = Math.min(sw - 1.001, Math.max(0, x)); y = Math.min(sh - 1.001, Math.max(0, y));
        const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
        const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
        const o = (v * W + u) * 4;
        for (let k = 0; k < 3; k++) {
          const top = sd[i00 + k] + (sd[i10 + k] - sd[i00 + k]) * fx;
          const bot = sd[i01 + k] + (sd[i11 + k] - sd[i01 + k]) * fx;
          od[o + k] = top + (bot - top) * fy;
        }
        od[o + 3] = 255;
      }
    }
    octx.putImageData(img, 0, 0);
    return out;
  }

  // ── Filters ──
  // original · enhance = brighter, punchier colours (photos, ID cards) · clean = white paper, darker text, keeps colour
  // grey = grey scan · bw = pure black text on white (saves ink, best for documents)
  const FILTERS = ['original', 'enhance', 'clean', 'grey', 'bw'];
  const luma = (d, i) => (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;

  function applyFilter(canvas, kind) {
    if (!FILTERS.includes(kind) || kind === 'original') return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const W = canvas.width, H = canvas.height;
    const im = ctx.getImageData(0, 0, W, H); const d = im.data;
    const hist = new Uint32Array(256); const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) hist[luma(d, i)]++;
    const pct = (p) => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * p) return v; } return 255; };
    const curve = (lo, hi, gamma) => {
      const lut = new Uint8ClampedArray(256);
      for (let v = 0; v < 256; v++) lut[v] = 255 * Math.pow(Math.min(1, Math.max(0, (v - lo) / Math.max(1, hi - lo))), gamma);
      return lut;
    };

    if (kind === 'enhance') {
      const lut = curve(pct(0.01), Math.max(pct(0.01) + 40, pct(0.99)), 0.92);
      for (let i = 0; i < d.length; i += 4) {
        const r = lut[d[i]], g = lut[d[i + 1]], b = lut[d[i + 2]];
        const l = (r * 77 + g * 150 + b * 29) >> 8;
        d[i] = l + (r - l) * 1.3; d[i + 1] = l + (g - l) * 1.3; d[i + 2] = l + (b - l) * 1.3; // more colour
      }
    } else if (kind === 'clean' || kind === 'grey') {
      const lo = pct(0.02), lut = curve(lo, Math.max(lo + 30, pct(kind === 'grey' ? 0.6 : 0.75)), kind === 'grey' ? 1.25 : 1.1);
      for (let i = 0; i < d.length; i += 4) {
        if (kind === 'grey') d[i] = d[i + 1] = d[i + 2] = lut[luma(d, i)];
        else { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
      }
    } else { // bw: each pixel against the brightness around it, so shadows don't turn black
      const g = new Uint8Array(W * H);
      for (let p = 0, i = 0; p < g.length; p++, i += 4) g[p] = luma(d, i);
      const sum = new Float64Array((W + 1) * (H + 1));
      for (let y = 0; y < H; y++) {
        let row = 0;
        for (let x = 0; x < W; x++) { row += g[y * W + x]; sum[(y + 1) * (W + 1) + x + 1] = sum[y * (W + 1) + x + 1] + row; }
      }
      const R = Math.max(4, Math.round(Math.max(W, H) / 40));
      const dark = pct(0.9) * 0.5; // clearly dark areas (photos, big letters) stay solid black
      for (let y = 0; y < H; y++) {
        const y0 = Math.max(0, y - R), y1 = Math.min(H, y + R + 1);
        for (let x = 0; x < W; x++) {
          const x0 = Math.max(0, x - R), x1 = Math.min(W, x + R + 1);
          const area = (x1 - x0) * (y1 - y0);
          const mean = (sum[y1 * (W + 1) + x1] - sum[y0 * (W + 1) + x1] - sum[y1 * (W + 1) + x0] + sum[y0 * (W + 1) + x0]) / area;
          const v = g[y * W + x] < dark || g[y * W + x] < mean * 0.88 - 4 ? 0 : 255;
          const i = (y * W + x) * 4; d[i] = d[i + 1] = d[i + 2] = v;
        }
      }
    }
    ctx.putImageData(im, 0, 0);
  }

  // ── Editor ──
  let state = null;

  function layoutStage() {
    const stage = $('edStage');
    const { src } = state;
    const bw = stage.clientWidth - 32, bh = stage.clientHeight - 32;
    const s = Math.min(bw / src.width, bh / src.height);
    const dw = Math.max(1, Math.round(src.width * s)), dh = Math.max(1, Math.round(src.height * s));
    const cv = $('edCanvas');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = dw * dpr; cv.height = dh * dpr;
    cv.style.width = dw + 'px'; cv.style.height = dh + 'px';
    const svg = $('edSvg');
    svg.setAttribute('width', dw); svg.setAttribute('height', dh); svg.setAttribute('viewBox', `0 0 ${dw} ${dh}`);
    state.scale = s; state.dw = dw; state.dh = dh;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(src, 0, 0, cv.width, cv.height);
    applyFilter(cv, state.filter);
    drawCorners();
  }

  function drawCorners() {
    const { corners, scale, dw, dh } = state;
    const pts = corners.map(([x, y]) => [x * scale, y * scale]);
    const poly = pts.map((p) => p.join(',')).join(' ');
    $('edSvg').innerHTML =
      `<path d="M0 0H${dw}V${dh}H0Z M${pts.map((p) => p.join(' ')).join(' L')}Z" fill="rgba(15,23,42,.55)" fill-rule="evenodd"/>` +
      `<polygon points="${poly}" fill="none" stroke="#60a5fa" stroke-width="2"/>` +
      pts.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="13" fill="rgba(255,255,255,.35)" stroke="#fff" stroke-width="3" class="${state.drag === i ? 'on' : ''}"/>`).join('');
  }

  const full = (c) => [[0, 0], [c.width, 0], [c.width, c.height], [0, c.height]];

  function pointerPos(e) {
    const r = $('edSvg').getBoundingClientRect();
    return [(e.clientX - r.left) / state.scale, (e.clientY - r.top) / state.scale];
  }

  function bindOnce() {
    if (bindOnce.done) return; bindOnce.done = true;
    const stage = $('edStage');
    stage.addEventListener('pointerdown', (e) => {
      if (!state) return;
      const [x, y] = pointerPos(e);
      let best = -1, bd = 48 / state.scale;
      state.corners.forEach(([cx, cy], i) => { const dd = Math.hypot(cx - x, cy - y); if (dd < bd) { bd = dd; best = i; } });
      if (best < 0) return;
      state.drag = best; stage.setPointerCapture(e.pointerId); e.preventDefault(); drawCorners();
    });
    stage.addEventListener('pointermove', (e) => {
      if (!state || state.drag == null) return;
      const [x, y] = pointerPos(e);
      state.corners[state.drag] = [Math.min(state.src.width, Math.max(0, x)), Math.min(state.src.height, Math.max(0, y))];
      drawCorners();
    });
    const end = () => { if (state && state.drag != null) { state.drag = null; drawCorners(); } };
    stage.addEventListener('pointerup', end); stage.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => { if (state) layoutStage(); });

    $('edRotate').addEventListener('click', () => {
      const { src } = state;
      const r = document.createElement('canvas'); r.width = src.height; r.height = src.width;
      const ctx = r.getContext('2d'); ctx.translate(r.width, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(src, 0, 0);
      const [tl, tr, br, bl] = state.corners;
      state.corners = [bl, tl, tr, br].map(([x, y]) => [src.height - y, x]);
      state.src = r; layoutStage();
    });
    $('edFind').addEventListener('click', () => {
      const found = detect(state.src);
      state.corners = found || full(state.src);
      $('edMsg').textContent = found ? 'Page found. Fine-tune the corners if needed.' : 'Could not find the page edges. Drag the 4 dots to the corners.';
      drawCorners();
    });
    $('edFull').addEventListener('click', () => { state.corners = full(state.src); $('edMsg').textContent = 'Whole photo selected.'; drawCorners(); });
    $('edFilter').addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      state.filter = b.dataset.f;
      $('edFilter').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      layoutStage();
    });
    $('edCancel').addEventListener('click', () => close(null));
    $('edDone').addEventListener('click', async () => {
      const btn = $('edDone'); btn.disabled = true; btn.textContent = 'Saving…';
      await new Promise((r) => setTimeout(r, 30)); // let the label paint before the heavy work
      try {
        const out = warp(state.src, state.corners);
        applyFilter(out, state.filter);
        close(await toFile(out, state.name.startsWith('scan') ? state.name : `${baseName(state.name)}-scan`));
      } catch (err) {
        $('edMsg').textContent = err.message;
      } finally { btn.disabled = false; btn.textContent = 'Use this'; }
    });
  }

  function close(result) {
    $('editor').hidden = true;
    document.body.style.overflow = '';
    const done = state?.resolve; state = null;
    done?.(result);
  }

  /** Opens the editor. Resolves with the straightened JPEG File, or null if cancelled. */
  async function edit(file, { autoDetect = false } = {}) {
    bindOnce();
    const src = toCanvas(await decode(file), EDIT_SIDE);
    return new Promise((resolve) => {
      const found = autoDetect ? detect(src) : null;
      state = { src, name: file.name || 'scan', corners: found || full(src), filter: 'original', drag: null, resolve };
      $('edMsg').textContent = found ? 'Page found. Drag the dots to fine-tune.' : 'Drag the 4 dots to the corners of the page or card.';
      $('edFilter').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.f === 'original'));
      $('editor').hidden = false;
      document.body.style.overflow = 'hidden';
      requestAnimationFrame(layoutStage);
    });
  }

  return { isImage, normalize, edit, decode, detectRGBA };
})();
