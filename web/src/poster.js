const QRCode = require('qrcode');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const config = require('./config');
const { printers } = require('./db');

const A4 = [595.28, 841.89];
const MM = 72 / 25.4;
const INK = rgb(0.06, 0.09, 0.16);
const BLUE = rgb(0.15, 0.39, 0.92);
const MUTED = rgb(0.39, 0.45, 0.55);
const LINE = rgb(0.8, 0.84, 0.88);

const qrUrl = (id) => `${config.publicUrl}/p/${encodeURIComponent(id)}`;
// The built-in PDF fonts have no ₹ sign.
const rs = (paise) => `Rs ${(paise / 100).toFixed(paise % 100 ? 2 : 0)}`;

/**
 * The printer's QR poster as an A4 PDF. Printed by the bridge app as its test page,
 * so a successful test also gives you the poster to stick next to this printer.
 */
async function posterPdf(p, { testInfo = '' } = {}) {
  const doc = await PDFDocument.create();
  doc.setTitle(`QR poster — ${p.name}`);
  const page = doc.addPage(A4);
  const [W, H] = A4;
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const reg = await doc.embedFont(StandardFonts.Helvetica);
  const center = (text, y, size, font = reg, color = INK) => {
    const t = String(text);
    let s = size;
    while (font.widthOfTextAtSize(t, s) > W - 30 * MM && s > 7) s -= 0.5; // shrink long lines to fit
    page.drawText(t, { x: (W - font.widthOfTextAtSize(t, s)) / 2, y, size: s, font, color });
  };

  let y = H - 22 * MM;
  center(p.free ? 'SCAN  ·  UPLOAD  ·  PRINT' : 'SCAN  ·  UPLOAD  ·  PAY  ·  PRINT', y, 14, bold, BLUE);
  y -= 15 * MM;
  center('Print from your phone', y, 38, bold);
  y -= 10 * MM;
  center(p.location ? `${p.name} — ${p.location}` : p.name, y, 16, reg, MUTED);

  // QR code, drawn as squares so it stays sharp at any printer resolution.
  const qr = QRCode.create(qrUrl(p.id), { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const quiet = 2;
  const size = 130 * MM;
  const cell = size / (n + quiet * 2);
  const left = (W - size) / 2;
  const top = y - 8 * MM;
  page.drawRectangle({ x: left, y: top - size, width: size, height: size, color: rgb(1, 1, 1), borderColor: LINE, borderWidth: 0.8 });
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.modules.get(r, c)) continue;
      page.drawRectangle({
        x: left + (c + quiet) * cell, y: top - (r + quiet + 1) * cell,
        width: cell + 0.05, height: cell + 0.05, color: rgb(0, 0, 0), // tiny overlap: no hairline gaps
      });
    }
  }
  y = top - size - 13 * MM;

  // Steps as pills.
  const steps = p.free ? ['1  Scan', '2  Choose file or take a photo', '3  Collect']
    : ['1  Scan', '2  Choose file', '3  Pay by UPI', '4  Collect'];
  const pad = 4 * MM, gap = 4 * MM, fs = 13;
  const widths = steps.map((s) => bold.widthOfTextAtSize(s, fs) + pad * 2);
  let x = (W - (widths.reduce((a, b) => a + b, 0) + gap * (steps.length - 1))) / 2;
  steps.forEach((s, i) => {
    page.drawRectangle({ x, y: y - 3 * MM, width: widths[i], height: 9 * MM, color: rgb(0.94, 0.96, 1) });
    page.drawText(s, { x: x + pad, y: y, size: fs, font: bold, color: INK });
    x += widths[i] + gap;
  });

  y -= 16 * MM;
  center(p.free ? 'Free printing'
    : `B&W ${rs(p.bw_rate)} / page${p.has_color ? `   ·   Colour ${rs(p.color_rate)} / page` : ''}`, y, 20, bold);
  y -= 10 * MM;
  center(p.free ? 'Documents  ·  Small print  ·  ID card front + back  ·  Passport photos  ·  Camera scan'
    : `Documents  ·  Small print  ·  ID card ${rs(printers.rate(p, 'idcard', true))}  ·  Passport photos ${rs(printers.rate(p, 'photo', true))} / sheet`, y, 12, reg);
  y -= 7 * MM;
  center('PDF or photos  ·  Google Drive links  ·  Share from WhatsApp  ·  No app needed', y, 12, reg, MUTED);

  // Footer
  center(qrUrl(p.id), 26 * MM, 10, reg, MUTED);
  center(p.free ? 'Your file is deleted as soon as it prints.'
    : "Your file is deleted as soon as it prints. If it doesn't print, you get your money back.", 20 * MM, 10, reg, MUTED);
  if (testInfo) center(testInfo, 11 * MM, 8, reg, LINE);

  return Buffer.from(await doc.save());
}

module.exports = { posterPdf, qrUrl };
