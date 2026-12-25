const express = require('express');
const config = require('./config');
const { printers, init } = require('./db');

/**
 * The home page: what the service is, prices, how it works, payments, contact and policies.
 * Payment gateways (Razorpay) review this page before approving live payments.
 */
const router = express.Router();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rs = (paise) => '₹' + (paise % 100 ? (paise / 100).toFixed(2) : String(paise / 100));

/** Lowest current price for each kind of print, from the printers in admin (falls back to the defaults). */
async function prices() {
  const out = { bw: config.defaultBwRate, color: config.defaultColorRate, id: null, photo: null, count: 0, places: [] };
  try {
    await init();
    const list = (await printers.all()).filter((p) => p.enabled && !p.free);
    if (list.length) {
      const min = (f) => Math.min(...list.map(f).filter((v) => v > 0));
      out.bw = min((p) => printers.rate(p, 'document', false));
      const c = min((p) => (p.has_color ? printers.rate(p, 'document', true) : 0));
      out.color = Number.isFinite(c) ? c : null;
      out.id = min((p) => printers.rate(p, 'idcard', false));
      out.photo = min((p) => printers.rate(p, 'photo', true));
      for (const k of ['id', 'photo']) if (!Number.isFinite(out[k])) out[k] = null;
      out.count = list.length;
      out.places = [...new Set(list.map((p) => (p.location || '').trim()).filter(Boolean))].slice(0, 6);
    }
  } catch { /* database not set up: show the default prices */ }
  return out;
}

const ICON = {
  scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  pay: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M7 15h3"/>',
  print: '<path d="M7 9V3h10v6M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2"/><rect x="7" y="14" width="10" height="7" rx="1"/>',
  shield: '<path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/>',
  bolt: '<path d="M13 3 5 14h6l-1 7 8-11h-6z"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  refund: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
};
const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg>`;

async function render() {
  const p = await prices();
  const c = config.contact;
  const shop = esc(config.shopName);
  const rzp = config.razorpayConfigured;
  const payText = rzp ? 'any UPI app, debit or credit card, net banking or wallet' : 'any UPI app (GPay, PhonePe, Paytm, BHIM)';
  const rows = [
    ['Black & white page', 'A4 document, per page', p.bw],
    p.color != null && ['Colour page', 'A4 document, per page', p.color],
    p.id != null && ['ID card copy', 'Front and back on one sheet', p.id],
    p.photo != null && ['Passport photos', 'Full sheet of photos', p.photo],
  ].filter(Boolean);
  const phoneHref = c.phone ? `tel:${esc(c.phone.replace(/[^\d+]/g, ''))}` : '';
  const year = new Date().getFullYear();
  const ld = {
    '@context': 'https://schema.org', '@type': 'LocalBusiness', name: config.shopName, legalName: c.owner,
    url: config.publicUrl, description: 'Self-service printing: scan the QR code on a printer, upload, pay online and collect your prints.',
    ...(c.phone && { telephone: c.phone }), ...(c.email && { email: c.email }), ...(c.address && { address: c.address }),
    priceRange: `${rs(p.bw)}+`, currenciesAccepted: 'INR', paymentAccepted: rzp ? 'UPI, Credit Card, Debit Card, Net Banking' : 'UPI',
  };

  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${shop} — Print from your phone. Scan, pay, collect.</title>
<meta name="description" content="Self-service printing by ${esc(c.owner)}. Scan the QR code on the printer, upload a PDF or photo, pay online by ${esc(payText)} and collect your prints in seconds. Prices shown before you pay.">
<meta name="theme-color" content="#E7ECF0"><meta name="color-scheme" content="light dark">
<link rel="icon" href="/icon-192.png"><link rel="canonical" href="${esc(config.publicUrl)}/">
<meta property="og:title" content="${shop} — Print from your phone"><meta property="og:description" content="Scan the QR, upload, pay online, collect your prints."><meta property="og:image" content="${esc(config.publicUrl)}/icon-512.png">
<script>(function(){var mq=matchMedia('(prefers-color-scheme: dark)');function a(){var k='auto';try{k=localStorage.getItem('qp-theme')||'auto'}catch(e){}var d=k==='dark'||(k==='auto'&&mq.matches);document.documentElement.dataset.theme=d?'dark':'light';var m=document.querySelector('meta[name=theme-color]');if(m)m.content=d?'#0E141B':'#E7ECF0'}a();mq.addEventListener&&mq.addEventListener('change',a)})();</script>
<link rel="stylesheet" href="/home.css">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
</head><body>
<header class="nav">
  <a class="logo" href="/">${shop}<i>.</i></a>
  <nav><a href="#how">How it works</a><a href="#pricing">Pricing</a><a href="#payments">Payments</a><a href="/contact">Contact</a></nav>
</header>
<main>
  <section class="hero">
    <div class="hero-copy">
      <div class="eyebrow">Self-service printing</div>
      <h1>Print from your phone<i>.</i><br><span>Scan, pay, collect.</span></h1>
      <p class="lead">Scan the QR code on any ${shop} printer, upload a PDF or photo, pay online and your pages print in seconds. No app, no login, no queue at the counter.</p>
      <div class="cta">
        <a class="btn" href="#how">See how it works</a>
        ${phoneHref ? `<a class="btn ghost" href="${phoneHref}">Call ${esc(c.phone)}</a>` : `<a class="btn ghost" href="/contact">Contact us</a>`}
      </div>
      <ul class="trust"><li>${icon('shield')} Secure online payment</li><li>${icon('refund')} Full refund if it doesn't print</li><li>${icon('trash')} Files deleted after printing</li></ul>
    </div>
    <div class="receipt" aria-label="Example order">
      <div class="r-head"><span>Example order</span><b>${shop}</b></div>
      <div class="r-row"><span>notes.pdf · 12 pages</span><span>B&amp;W</span></div>
      <div class="r-row"><span>12 × ${rs(p.bw)}</span><span>${rs(12 * p.bw)}</span></div>
      <div class="r-row muted"><span>Delivery</span><span>At the printer · free</span></div>
      <div class="r-total"><span>Total</span><b>${rs(12 * p.bw)}</b></div>
      <div class="r-pay">${icon('pay')} Paid online${rzp ? ' via UPI / card' : ' via UPI'}</div>
      <div class="r-status"><i></i> Printed — collect from the tray</div>
    </div>
  </section>

  <section id="how" class="block">
    <div class="eyebrow">How it works</div>
    <h2>Four steps, about a minute<i>.</i></h2>
    <ol class="steps">
      <li>${icon('scan')}<b>Scan the QR</b><span>On the printer, with your phone camera.</span></li>
      <li>${icon('file')}<b>Upload your file</b><span>PDF or photos, from Files, Gallery, WhatsApp or Google Drive.</span></li>
      <li>${icon('pay')}<b>Check &amp; pay</b><span>See a preview and the exact price, then pay online.</span></li>
      <li>${icon('print')}<b>Collect</b><span>It prints straight away. Your phone shows when it's done.</span></li>
    </ol>
  </section>

  <section id="pricing" class="block">
    <div class="eyebrow">Pricing</div>
    <h2>Clear prices, shown before you pay<i>.</i></h2>
    <p class="sub">Prices start from the rates below and can differ by printer and location. The exact total for your order — in Indian Rupees, including all charges — is always shown on your phone before you pay. No hidden fees.</p>
    <div class="price-card">
      ${rows.map(([n, d, v]) => `<div class="price"><div><b>${n}</b><span>${d}</span></div><em><small>from</small>${rs(v)}</em></div>`).join('')}
    </div>
    <p class="note">Rates are set per printer and may change. Larger paper sizes, where a printer offers them, cost more than A4. The price shown on your phone at checkout is the price you pay.</p>
  </section>

  <section id="payments" class="block two">
    <div>
      <div class="eyebrow">Payments</div>
      <h2>Pay safely, online<i>.</i></h2>
      <p class="sub">Pay with ${esc(payText)}.${rzp ? ' Card and bank payments are processed by Razorpay, a PCI-DSS compliant payment gateway — we never see or store your card details.' : ''}</p>
      <div class="chips">${['UPI', ...(rzp ? ['Debit card', 'Credit card', 'Net banking', 'Wallets'] : ['GPay', 'PhonePe', 'Paytm', 'BHIM'])].map((x) => `<span>${x}</span>`).join('')}</div>
    </div>
    <div class="facts">
      <div>${icon('bolt')}<b>Delivered instantly</b><span>Your order is delivered as printed pages at the printer — nothing is shipped. <a href="/shipping">Delivery policy</a></span></div>
      <div>${icon('refund')}<b>Automatic refunds</b><span>If a paid order can't be printed, you get a full refund. <a href="/refunds">Refund policy</a></span></div>
      <div>${icon('trash')}<b>Private by design</b><span>No account needed. Files are deleted as soon as they print. <a href="/privacy">Privacy policy</a></span></div>
    </div>
  </section>

  <section class="block contact">
    <div class="eyebrow">Contact</div>
    <h2>Talk to us<i>.</i></h2>
    <div class="contact-card">
      <div><small>Business</small><b>${esc(c.owner)}</b></div>
      ${c.address ? `<div><small>Address</small><b>${esc(c.address)}</b></div>` : ''}
      ${c.phone ? `<div><small>Phone</small><b><a href="${phoneHref}">${esc(c.phone)}</a></b></div>` : ''}
      ${c.email ? `<div><small>Email</small><b><a href="mailto:${esc(c.email)}">${esc(c.email)}</a></b></div>` : ''}
      ${p.places.length ? `<div><small>Printer locations</small><b>${p.places.map(esc).join(' · ')}</b></div>` : ''}
    </div>
  </section>
</main>
<footer class="foot">
  <nav><a href="/terms">Terms &amp; Conditions</a><a href="/refunds">Cancellation &amp; Refunds</a><a href="/shipping">Shipping &amp; Delivery</a><a href="/privacy">Privacy Policy</a><a href="/contact">Contact Us</a></nav>
  <p>© ${year} ${esc(c.owner)}. All rights reserved.</p>
</footer>
</body></html>`;
}

router.get('/', async (req, res, next) => {
  try { res.type('html').set('Cache-Control', 'public, max-age=60').send(await render()); } catch (e) { next(e); }
});

module.exports = router;
