const { PDFDocument, degrees, rgb, pushGraphicsState, popGraphicsState, rectangle, clip, endPath } = require('pdf-lib');

// Sizes in PDF points (1/72 inch).
const MM = 72 / 25.4;
const A4 = [595.28, 841.89];
const MARGIN = 14; // ~5 mm, inside most printers' unprintable border
const CUT = rgb(0.72, 0.72, 0.72);

class UserError extends Error {}

// Sheet sizes in points, the printer's name for each, and the price multiplier (A3 is twice A4).
const PAPERS = {
  a4: { label: 'A4', size: [595.28, 841.89], media: 'iso_a4_210x297mm', factor: 1 },
  a3: { label: 'A3', size: [841.89, 1190.55], media: 'iso_a3_297x420mm', factor: 2 },
  a5: { label: 'A5', size: [419.53, 595.28], media: 'iso_a5_148x210mm', factor: 1 },
  letter: { label: 'Letter', size: [612, 792], media: 'na_letter_8.5x11in', factor: 1 },
  legal: { label: 'Legal', size: [612, 1008], media: 'na_legal_8.5x14in', factor: 1 },
};
const FITS = ['fit', 'fill', 'actual'];
const ORIENTS = ['auto', 'portrait', 'landscape'];

/** Detect the real file type from its first bytes, not from the name the phone sent. */
function sniff(buf) {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  return null;
}

/** EXIF orientation of a JPEG (1 = upright, 3 = upside down, 6 = turn right, 8 = turn left). */
function jpegOrientation(buf) {
  try {
    let i = 2;
    while (i + 4 < buf.length && buf[i] === 0xff) {
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker === 0xe1 && buf.subarray(i + 4, i + 10).toString('latin1') === 'Exif\0\0') {
        const t = i + 10;
        const le = buf.subarray(t, t + 2).toString('latin1') === 'II';
        const u16 = (o) => (le ? buf.readUInt16LE(t + o) : buf.readUInt16BE(t + o));
        const u32 = (o) => (le ? buf.readUInt32LE(t + o) : buf.readUInt32BE(t + o));
        const ifd = u32(4);
        const n = u16(ifd);
        for (let k = 0; k < n; k++) {
          const e = ifd + 2 + k * 12;
          if (u16(e) === 0x0112) return u16(e + 8);
        }
        return 1;
      }
      if (marker === 0xda) break; // image data starts; no EXIF before it
      i += 2 + len;
    }
  } catch {}
  return 1;
}

/**
 * Combines the uploaded PDFs and photos, in order, into one PDF.
 * A photo becomes a page the exact shape of the photo, so later layouts
 * (ID card, passport, small print) can place it without white borders.
 */
async function combine(files) {
  const out = await PDFDocument.create();
  for (const f of files) {
    const type = sniff(f.buffer);
    if (type === 'pdf') {
      let src;
      try {
        src = await PDFDocument.load(f.buffer.byteOffset ? new Uint8Array(f.buffer) : f.buffer, { updateMetadata: false });
      } catch (e) {
        throw new UserError(`"${f.originalname}" could not be opened. If it has a password, remove it and try again.`);
      }
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach((p) => out.addPage(p));
    } else if (type === 'jpg' || type === 'png') {
      // pdf-lib reads the whole underlying memory, so small Node buffers (which share a pool) are copied out first.
      const bytes = f.buffer.byteOffset ? new Uint8Array(f.buffer) : f.buffer;
      const img = type === 'jpg' ? await out.embedJpg(bytes) : await out.embedPng(bytes);
      // Phone cameras save the picture sideways and add a "rotate me" tag; apply it.
      const orient = type === 'jpg' ? jpegOrientation(f.buffer) : 1;
      const sideways = orient === 6 || orient === 8;
      const [iw, ih] = sideways ? [img.height, img.width] : [img.width, img.height];
      const [pw, ph] = iw > ih ? [A4[1], A4[0]] : A4;
      const s = Math.min(pw / iw, ph / ih);
      const w = img.width * s, h = img.height * s; // drawn size before rotation
      const page = out.addPage([iw * s, ih * s]);
      if (orient === 6) page.drawImage(img, { x: 0, y: w, width: w, height: h, rotate: degrees(-90) });
      else if (orient === 8) page.drawImage(img, { x: h, y: 0, width: w, height: h, rotate: degrees(90) });
      else if (orient === 3) page.drawImage(img, { x: w, y: h, width: w, height: h, rotate: degrees(180) });
      else page.drawImage(img, { x: 0, y: 0, width: w, height: h });
    } else {
      if (/\.(docx?|xlsx?|pptx?|odt|rtf)$/i.test(f.originalname || '')) {
        throw new UserError(`"${f.originalname}" is an Office file. Save it as PDF first (Word/Docs: File → Download/Save as → PDF), or share it as a Google Docs link.`);
      }
      throw new UserError(`"${f.originalname}" is not a PDF, JPG or PNG.`);
    }
  }
  if (out.getPageCount() === 0) throw new UserError('The file has no pages.');
  return out;
}

/** "all" or "1-3, 5, 8-10" -> sorted unique zero-based page indexes. */
function parsePages(spec, total) {
  const s = String(spec || 'all').trim().toLowerCase();
  if (s === '' || s === 'all') return [...Array(total).keys()];
  const set = new Set();
  for (const part of s.split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new UserError(`"${part}" is not a page number or range like 2-5.`);
    let a = Number(m[1]), b = Number(m[2] || m[1]);
    if (a > b) [a, b] = [b, a];
    if (a < 1 || b > total) throw new UserError(`Pages must be between 1 and ${total}.`);
    for (let i = a; i <= b; i++) set.add(i - 1);
  }
  if (!set.size) throw new UserError('Choose at least one page.');
  return [...set].sort((x, y) => x - y);
}

// ── Placing one source page inside a box ──

/**
 * Draws an embedded page inside box {x, y, w, h}.
 * fit: 'contain' (whole page visible), 'cover' (fills the box, edges cropped) or 'actual' (100 % size, centred, cropped if too big).
 * autoRotate: turn the page 90° when its shape doesn't match the box (e.g. a card photographed upright).
 * sourceRotation: the page's own /Rotate (clockwise degrees), so rotated PDF pages still come out upright.
 * turn: extra clockwise turn chosen by the customer (0, 90, 180, 270).
 */
function place(sheet, emb, box, { fit = 'contain', autoRotate = false, sourceRotation = 0, turn = 0, border = null } = {}) {
  if (!emb) { // blank page: keep its slot empty
    if (border) sheet.drawRectangle({ x: box.x, y: box.y, width: box.w, height: box.h, borderColor: CUT, borderWidth: 0.6 });
    return;
  }
  let theta = (720 - ((sourceRotation + turn) % 360)) % 360; // counter-clockwise turn to apply
  const turned = (t) => t % 180 !== 0;
  let dw = turned(theta) ? emb.height : emb.width;
  let dh = turned(theta) ? emb.width : emb.height;
  if (autoRotate && (dw > dh) !== (box.w > box.h) && Math.abs(dw - dh) > 1) {
    theta = (theta + 90) % 360;
    [dw, dh] = [dh, dw];
  }
  const s = fit === 'actual' ? 1 : fit === 'cover' ? Math.max(box.w / dw, box.h / dh) : Math.min(box.w / dw, box.h / dh);
  const W = emb.width * s, H = emb.height * s;
  const DW = dw * s, DH = dh * s;
  const left = box.x + (box.w - DW) / 2, bottom = box.y + (box.h - DH) / 2;
  const at = {
    0: [left, bottom], 90: [left + H, bottom], 180: [left + W, bottom + H], 270: [left, bottom + W],
  }[theta];

  const crop = fit === 'cover' || fit === 'actual';
  if (crop) sheet.pushOperators(pushGraphicsState(), rectangle(box.x, box.y, box.w, box.h), clip(), endPath());
  sheet.drawPage(emb, { x: at[0], y: at[1], width: W, height: H, rotate: degrees(theta) });
  if (crop) sheet.pushOperators(popGraphicsState());
  if (border) {
    sheet.drawRectangle({ x: box.x, y: box.y, width: box.w, height: box.h, borderColor: CUT, borderWidth: 0.6, borderDashArray: border === 'dash' ? [3, 2] : undefined });
  }
}

/**
 * Customer crops: { all: [x0, y0, x1, y1] } or { "<page index>": [...] }, as fractions of the page
 * the way it looks on screen (0,0 = top-left). A page's own crop wins over "all".
 */
function cleanCrops(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(0, 200)) {
    if (!(k === 'all' || /^\d{1,4}$/.test(k)) || !Array.isArray(v) || v.length !== 4) continue;
    let [x0, y0, x1, y1] = v.map((n) => Math.min(1, Math.max(0, Number(n) || 0)));
    if (x0 > x1) [x0, x1] = [x1, x0];
    if (y0 > y1) [y0, y1] = [y1, y0];
    if (x1 - x0 < 0.03 || y1 - y0 < 0.03) continue; // too small to be meant
    if (x0 < 0.002 && y0 < 0.002 && x1 > 0.998 && y1 > 0.998) continue; // whole page = no crop
    out[k] = [x0, y0, x1, y1].map((n) => Math.round(n * 10000) / 10000);
  }
  return out;
}
const cropFor = (crops, i) => crops?.[String(i)] || crops?.all || null;

/** Turns an on-screen crop into the page's own (unrotated) PDF box. */
function cropBox(page, [x0, y0, x1, y1]) {
  const mb = page.getMediaBox();
  const W = mb.width, H = mb.height;
  const r = ((page.getRotation().angle || 0) % 360 + 360) % 360;
  const toPdf = (u, v) => ({
    0: [u * W, (1 - v) * H], 90: [v * W, u * H], 180: [(1 - u) * W, v * H], 270: [(1 - v) * W, (1 - u) * H],
  }[r] || [u * W, (1 - v) * H]);
  const [ax, ay] = toPdf(x0, y0), [bx, by] = toPdf(x1, y1);
  return { left: mb.x + Math.min(ax, bx), right: mb.x + Math.max(ax, bx), bottom: mb.y + Math.min(ay, by), top: mb.y + Math.max(ay, by) };
}

/** Embeds one page (cropped if asked); a blank page (no content at all) becomes null and is left empty on the sheet. */
async function embed(out, page, crop = null) {
  // pdf-lib can't embed a page that has no content stream (a truly blank page), and only fails later on save.
  if (!page.node.Contents()) return null;
  const [emb] = await out.embedPages([page], crop ? [cropBox(page, crop)] : undefined);
  return emb;
}

async function load(sourceBytes, indexes, crops = {}) {
  const src = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  const out = await PDFDocument.create();
  const pages = indexes.map((i) => src.getPage(i));
  const embedded = [];
  for (let k = 0; k < pages.length; k++) embedded.push(await embed(out, pages[k], cropFor(crops, indexes[k])));
  return { src, out, pages, embedded, rotations: pages.map((p) => p.getRotation().angle || 0) };
}

/** True when a w×h page is already this sheet size (either way round), within 3 %. */
const sameSize = (w, h, [sw, sh]) => {
  const [a, b] = w < h ? [w, h] : [h, w];
  return Math.abs(a - sw) < sw * 0.03 && Math.abs(b - sh) < sh * 0.03;
};
const oriented = ([w, h], landscape) => (landscape ? [h, w] : [w, h]);

// ── Layouts. Each returns the print-ready PDF and how many sheets it has. ──

/**
 * Normal printing on the chosen sheet size.
 *  fit:    'fit' = whole page visible, shrunk or enlarged to the sheet (pages already this size print as they are)
 *          'fill' = fills the whole sheet edge to edge, cropping what sticks out
 *          'actual' = 100 % size, centred; cropped if bigger than the sheet
 *  orient: 'auto' follows each page's shape; 'portrait' / 'landscape' force the sheet direction.
 */
async function layoutDocument(sourceBytes, indexes, paper = PAPERS.a4, fit = 'fit', orient = 'auto', crops = {}) {
  const src = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  const out = await PDFDocument.create();
  for (const i of indexes) {
    const page = src.getPage(i);
    const crop = cropFor(crops, i);
    let { width, height } = page.getSize();
    const rot = page.getRotation().angle || 0;
    if (crop) { // shape after cropping; the crop is measured across the page as it looks on screen
      const [sx, sy] = [crop[2] - crop[0], crop[3] - crop[1]];
      if (rot % 180) { width *= sy; height *= sx; } else { width *= sx; height *= sy; }
    }
    const pageLandscape = (rot % 180 ? height : width) > (rot % 180 ? width : height);
    const landscape = orient === 'auto' ? pageLandscape : orient === 'landscape';
    if (!crop && fit === 'fit' && landscape === pageLandscape && sameSize(width, height, paper.size)) {
      const [copy] = await out.copyPages(src, [i]); // already the right size: untouched, sharpest
      out.addPage(copy);
      continue;
    }
    const emb = await embed(out, page, crop);
    const [sw, sh] = oriented(paper.size, landscape);
    const sheet = out.addPage([sw, sh]);
    const box = fit === 'fit' ? { x: MARGIN, y: MARGIN, w: sw - 2 * MARGIN, h: sh - 2 * MARGIN } : { x: 0, y: 0, w: sw, h: sh };
    place(sheet, emb, box, { sourceRotation: rot, fit: fit === 'fill' ? 'cover' : fit === 'actual' ? 'actual' : 'contain' });
  }
  return out;
}

const NUP = { 2: [2, 1, true], 4: [2, 2, false], 6: [2, 3, false], 9: [3, 3, false], 16: [4, 4, false] };

/** Small print: 2, 4, 6, 9 or 16 pages on one sheet, in reading order. */
async function layoutSmall(sourceBytes, indexes, perSheet, paper = PAPERS.a4, crops = {}) {
  const spec = NUP[perSheet];
  if (!spec) throw new UserError('Choose 2, 4, 6, 9 or 16 pages per sheet.');
  const [cols, rows, landscape] = spec;
  const { out, embedded, rotations } = await load(sourceBytes, indexes, crops);
  const [sw, sh] = oriented(paper.size, landscape);
  const gap = 8;
  const cw = (sw - 2 * MARGIN - (cols - 1) * gap) / cols;
  const ch = (sh - 2 * MARGIN - (rows - 1) * gap) / rows;
  let sheet = null;
  embedded.forEach((emb, n) => {
    const slot = n % perSheet;
    if (slot === 0) sheet = out.addPage([sw, sh]);
    const c = slot % cols, r = Math.floor(slot / cols);
    const box = { x: MARGIN + c * (cw + gap), y: sh - MARGIN - (r + 1) * ch - r * gap, w: cw, h: ch };
    place(sheet, emb, box, { sourceRotation: rotations[n], border: perSheet >= 4 ? 'line' : null });
  });
  return out;
}

// ID-1 card size (Aadhaar, PAN, voter ID, driving licence, ATM card): 85.6 × 54 mm
const CARD = [85.6 * MM, 54 * MM];

/**
 * ID card: front and back side by side at real card size, with dashed cut lines.
 * Uses the first two chosen pages (photos or PDF pages); one page = front only.
 * setsPerSheet: 1, 2 or 4 copies of the card on one sheet.
 */
const CARD_SIDES = ['both', 'stacked', 'front'];

/**
 * ID cards at real size with cut lines. sides: both = front and back side by side,
 * stacked = back below the front (fold or cut as a pair), front = front only.
 */
async function layoutIdCard(sourceBytes, indexes, setsPerSheet, turns = [], paper = PAPERS.a4, crops = {}, sides = 'both') {
  if (![1, 2, 4].includes(setsPerSheet)) throw new UserError('Choose 1, 2 or 4 cards per sheet.');
  if (!CARD_SIDES.includes(sides)) sides = 'both';
  const { out, embedded, rotations } = await load(sourceBytes, indexes.slice(0, sides === 'front' ? 1 : 2), crops);
  const [SW, SH] = paper.size;
  const sheet = out.addPage([SW, SH]);
  const [cw, ch] = CARD;
  const gapX = 10 * MM, gapY = 9 * MM, pairGap = 4 * MM;
  const two = embedded.length === 2;
  // One "set" is the front (and back). Side-by-side sets go one per row; the others two per row.
  const setW = two && sides === 'both' ? 2 * cw + gapX : cw;
  const setH = two && sides === 'stacked' ? 2 * ch + pairGap : ch;
  const cols = setW > cw || setsPerSheet === 1 ? 1 : 2;
  const rows = Math.ceil(setsPerSheet / cols);
  const gridW = cols * setW + (cols - 1) * gapX;
  if (gridW > SW - 10 * MM || rows * setH + (rows - 1) * gapY > SH - 30 * MM) throw new UserError(`That many cards don't fit on ${paper.label}. Choose fewer.`);
  const x0 = (SW - gridW) / 2;
  const top = SH - 22 * MM;
  for (let n = 0; n < setsPerSheet; n++) {
    const c = n % cols, r = Math.floor(n / cols);
    const sx = x0 + c * (setW + gapX), sy = top - r * (setH + gapY); // top-left of this set
    embedded.forEach((emb, k) => {
      const box = sides === 'stacked'
        ? { x: sx, y: sy - (k + 1) * ch - k * pairGap, w: cw, h: ch }
        : { x: sx + k * (cw + gapX), y: sy - ch, w: cw, h: ch };
      place(sheet, emb, box, { fit: 'contain', sourceRotation: rotations[k], turn: turns[k] || 0, border: 'dash' });
    });
  }
  return out;
}

// Photo sizes: [width mm, height mm, columns on A4]
const PHOTO = {
  passport: [35, 45, 5], // India passport / visa / most forms
  stamp: [20, 25, 8],
};

/** Passport / stamp photos: the first chosen photo repeated in a grid, cropped to size, with cut lines. */
async function layoutPhotos(sourceBytes, indexes, size, count, turn = 0, paper = PAPERS.a4, crops = {}) {
  const spec = PHOTO[size];
  if (!spec) throw new UserError('Choose a photo size.');
  const [wmm, hmm] = spec;
  const [SW, SH] = paper.size;
  const pw = wmm * MM, ph = hmm * MM, gap = 2 * MM;
  const cols = Math.min(spec[2] * 2, Math.floor((SW - 2 * 10 * MM + gap) / (pw + gap)));
  const rowsFit = Math.floor((SH - 2 * 10 * MM + gap) / (ph + gap));
  const max = cols * rowsFit;
  if (!(count >= 1 && count <= max)) throw new UserError(`Up to ${max} photos of this size fit on one ${paper.label} sheet.`);
  const { out, embedded, rotations } = await load(sourceBytes, indexes.slice(0, 1), crops);
  const sheet = out.addPage([SW, SH]);
  const usedCols = Math.min(cols, count);
  const x0 = (SW - (usedCols * pw + (usedCols - 1) * gap)) / 2;
  const top = SH - 10 * MM;
  for (let n = 0; n < count; n++) {
    const c = n % cols, r = Math.floor(n / cols);
    place(sheet, embedded[0], { x: x0 + c * (pw + gap), y: top - (r + 1) * ph - r * gap, w: pw, h: ph },
      { fit: 'cover', sourceRotation: rotations[0], turn, border: 'line' });
  }
  return out;
}

/**
 * Builds the print-ready PDF for the chosen print type.
 * opts: { mode: document|small|idcard|photo, pages, perSheet, cardsPerSheet, photoSize, photoCount, turns: [front, back] }
 */
async function layout(sourceBytes, sourcePages, opts) {
  const indexes = parsePages(opts.pages, sourcePages);
  const turns = (Array.isArray(opts.turns) ? opts.turns : []).slice(0, 2)
    .map((t) => (((Math.round(Number(t) / 90) * 90) % 360) + 360) % 360);
  const paper = PAPERS[opts.paper] || PAPERS.a4;
  const fit = FITS.includes(opts.fit) ? opts.fit : 'fit';
  const orient = ORIENTS.includes(opts.orient) ? opts.orient : 'auto';
  const crops = cleanCrops(opts.crops);
  let doc;
  switch (opts.mode) {
    case 'small': doc = await layoutSmall(sourceBytes, indexes, Number(opts.perSheet), paper, crops); break;
    case 'idcard': doc = await layoutIdCard(sourceBytes, indexes, Number(opts.cardsPerSheet || 1), turns, paper, crops, opts.sides); break;
    case 'photo': doc = await layoutPhotos(sourceBytes, indexes, opts.photoSize || 'passport', Number(opts.photoCount), turns[0] || 0, paper, crops); break;
    case 'document': case undefined: case '': doc = await layoutDocument(sourceBytes, indexes, paper, fit, orient, crops); break;
    default: throw new UserError('Unknown print type.');
  }
  return { bytes: Buffer.from(await doc.save()), sheets: doc.getPageCount(), usedPages: indexes.length, paper };
}

/** Kept for older callers: just the chosen pages. */
async function selectPages(sourceBytes, indexes) {
  const src = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, indexes);
  pages.forEach((p) => out.addPage(p));
  return Buffer.from(await out.save());
}

module.exports = { PAPERS, FITS, ORIENTS, CARD_SIDES, cleanCrops, combine, jpegOrientation, parsePages, selectPages, layout, sniff, UserError, PHOTO, NUP, CARD, A4 };
