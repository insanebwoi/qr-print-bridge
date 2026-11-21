const { PDFDocument } = require('pdf-lib');

// A4 in PDF points (1/72 inch)
const A4 = [595.28, 841.89];
const MARGIN = 14; // ~5 mm, inside most printers' unprintable border

class UserError extends Error {}

/** Detect the real file type from its first bytes, not from the name the phone sent. */
function sniff(buf) {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  return null;
}

/** Combines the uploaded PDFs and photos, in order, into one PDF. Photos are fitted onto A4. */
async function combine(files) {
  const out = await PDFDocument.create();
  for (const f of files) {
    const type = sniff(f.buffer);
    if (type === 'pdf') {
      let src;
      try {
        src = await PDFDocument.load(f.buffer, { updateMetadata: false });
      } catch (e) {
        throw new UserError(`"${f.originalname}" could not be opened. If it has a password, remove it and try again.`);
      }
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach((p) => out.addPage(p));
    } else if (type === 'jpg' || type === 'png') {
      const img = type === 'jpg' ? await out.embedJpg(f.buffer) : await out.embedPng(f.buffer);
      // Landscape photos go on a landscape page so they print as large as possible.
      const landscape = img.width > img.height;
      const [pw, ph] = landscape ? [A4[1], A4[0]] : A4;
      const page = out.addPage([pw, ph]);
      const scale = Math.min((pw - 2 * MARGIN) / img.width, (ph - 2 * MARGIN) / img.height);
      const w = img.width * scale, h = img.height * scale;
      page.drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
    } else {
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

/** Builds the final print-ready PDF with only the chosen pages. */
async function selectPages(sourceBytes, indexes) {
  const src = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, indexes);
  pages.forEach((p) => out.addPage(p));
  return Buffer.from(await out.save());
}

module.exports = { combine, parsePages, selectPages, sniff, UserError };
