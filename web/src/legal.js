const express = require('express');
const config = require('./config');

/**
 * Terms, privacy, refund and contact pages. Razorpay (and most payment gateways) check that a site
 * has these before switching on live payments. Contact details come from CONTACT_EMAIL,
 * CONTACT_PHONE, SHOP_ADDRESS and BUSINESS_NAME.
 */
const router = express.Router();

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGES = [['terms', 'Terms & Conditions'], ['refunds', 'Cancellation & Refunds'], ['shipping', 'Shipping & Delivery'], ['privacy', 'Privacy Policy'], ['contact', 'Contact Us']];

function contactBlock() {
  const c = config.contact;
  const rows = [
    ['Business', c.owner],
    c.address && ['Address', c.address],
    c.phone && ['Phone', `<a href="tel:${esc(c.phone.replace(/\s/g, ''))}">${esc(c.phone)}</a>`],
    c.email && ['Email', `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>`],
  ].filter(Boolean);
  return `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${k === 'Phone' || k === 'Email' ? v : esc(v)}</dd>`).join('')}</dl>`;
}

function body(page) {
  const shop = esc(config.shopName);
  const owner = esc(config.contact.owner);
  switch (page) {
    case 'terms': return `
      <p>${shop} is a self-service printing service run by ${owner}. You scan the QR code on a printer, upload a file, pay, and the printer prints it.</p>
      <h2>The service</h2>
      <ul>
        <li>The price for each order is shown before you pay and depends on the number of pages, copies, colour and paper size.</li>
        <li>Payments are made online by UPI${config.paymentMethods.includes('razorpay') ? ', or by card, UPI, net banking or wallet through Razorpay' : ''}. Prices are in Indian Rupees and include all charges.</li>
        <li>Printing starts automatically once the payment is confirmed. Collect your prints from the printer straight away.</li>
        <li>You must have the right to print the files you upload. Do not upload anything illegal, harmful or that infringes someone else's rights.</li>
      </ul>
      <h2>Quality and liability</h2>
      <p>We print the file exactly as shown in the preview before payment. If the printer fails, runs out of paper or ink, or your order does not print, you are refunded as described in the <a href="/refunds">refund policy</a>. Our liability for any order is limited to the amount paid for it.</p>
      <h2>Changes</h2>
      <p>We may update these terms and our prices. The price shown at the time you pay is the price you are charged.</p>
      <h2>Contact</h2>${contactBlock()}`;
    case 'refunds': return `
      <p>Every order is printed on demand at the moment you pay, so there is nothing to ship and nothing to cancel later.</p>
      <h2>Automatic full refunds</h2>
      <p>You get a <b>full refund</b> if your paid order cannot be printed, for example when:</p>
      <ul>
        <li>the printer goes offline, jams, or runs out of paper or ink before printing your order;</li>
        <li>the order is not picked up by the printer within 20 minutes of payment;</li>
        <li>the payment was taken but the order could not be confirmed.</li>
      </ul>
      <h2>How refunds are paid</h2>
      <ul>
        ${config.paymentMethods.includes('razorpay') ? '<li><b>Card, UPI, net banking or wallet via Razorpay:</b> the refund starts automatically and reaches your original payment method in 5–7 working days, depending on your bank.</li>' : ''}
        ${config.paymentMethods.includes('upi') ? '<li><b>Direct UPI:</b> enter your UPI ID on the order screen when asked. The refund is sent to it within 2 working days.</li>' : ''}
      </ul>
      <h2>Cancellation</h2>
      <p>You can cancel at any time before paying by closing the page; unpaid uploads are deleted within an hour. Once a paid order has printed, it cannot be cancelled. If a print is faulty (blank, cut off, or not matching the preview), contact us within 24 hours with your order number and we will reprint it or refund it.</p>
      <h2>Contact</h2>${contactBlock()}`;
    case 'shipping': return `
      <p>${shop} is a self-service printing service. Nothing is shipped or couriered: your order is delivered as printed pages at the printer you scanned.</p>
      <h2>Delivery time</h2>
      <ul>
        <li>Printing starts automatically as soon as your payment is confirmed, usually within a minute.</li>
        <li>Collect your prints from the printer's output tray straight away. The order screen on your phone shows when it has printed.</li>
        <li>There are no delivery or shipping charges.</li>
      </ul>
      <h2>If your order doesn't print</h2>
      <p>If the printer is offline or the order cannot be printed within 20 minutes of payment, it is cancelled and refunded in full, as described in the <a href="/refunds">refund policy</a>.</p>
      <h2>Contact</h2>${contactBlock()}`;
    case 'privacy': return `
      <p>This policy explains what ${shop} (run by ${owner}) does with your information.</p>
      <h2>Your files</h2>
      <p>Files you upload are used only to print your order. They are deleted as soon as the order prints, and unpaid uploads are deleted within an hour. We do not look at, keep or share your files.</p>
      <h2>Payments</h2>
      <p>${config.paymentMethods.includes('razorpay') ? 'Card, bank and UPI details entered in the Razorpay checkout are handled by Razorpay Software Pvt Ltd and never reach our servers. ' : ''}We keep the order number, amount, payment reference and time of each order for our accounts and for refunds.</p>
      <h2>What we don't collect</h2>
      <p>You don't need an account. We don't ask for your name or address, and we don't use advertising or tracking cookies.</p>
      <h2>Contact</h2>${contactBlock()}`;
    default: return `
      <p>Questions about an order, a refund or a print? Get in touch and include your order number if you have it.</p>
      ${contactBlock()}`;
  }
}

function render(page, title) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — ${esc(config.shopName)}</title>
<style>
  body{font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;background:#f8fafc;margin:0}
  main{max-width:720px;margin:0 auto;padding:24px 20px 48px}
  h1{font-size:26px;margin:8px 0 16px} h2{font-size:18px;margin:24px 0 6px}
  nav{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:14px;margin-bottom:12px} a{color:#2563eb}
  dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px} dt{color:#64748b} dd{margin:0}
  .muted{color:#64748b;font-size:13px;margin-top:32px}
</style><link rel="stylesheet" href="/delogen.css"></head><body><main>
<nav>${PAGES.map(([k, t]) => `<a href="/${k}"${k === page ? ' aria-current="page"' : ''}>${t}</a>`).join('')}</nav>
<h1>${esc(title)}</h1>${body(page)}
<p class="muted">${esc(config.contact.owner)} · Last updated ${new Date().getFullYear()}</p>
</main></body></html>`;
}

for (const [page, title] of PAGES) {
  router.get(`/${page}`, (req, res) => res.type('html').set('Cache-Control', 'public, max-age=300').send(render(page, title)));
}
// Common alternative addresses
for (const [alias, page] of [['refund', 'refunds'], ['refund-policy', 'refunds'], ['privacy-policy', 'privacy'], ['terms-and-conditions', 'terms'], ['contact-us', 'contact'], ['delivery', 'shipping'], ['shipping-policy', 'shipping']]) {
  router.get(`/${alias}`, (req, res) => res.redirect(301, `/${page}`));
}

module.exports = router;
