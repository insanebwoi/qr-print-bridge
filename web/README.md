# QR Print — web app

Customer page, payments, admin and the API the Print Bridge phone app talks to.

```
QR on printer → /p/<printer-id> → upload PDF/photos → pages, copies, colour → pay (Razorpay)
  → job marked paid → bridge phone collects it → prints → "Printed" on the customer's screen
```

Node.js 22.5+ only, with no database server: it uses the SQLite built into Node and stores files in `data/`.

## Run it on your Mac (test mode, no real money)

```bash
cd web
npm install
cp .env.example .env     # then set ADMIN_PASSWORD and DEV_FAKE_PAYMENTS=1
npm start
```

1. Open `http://localhost:3000/admin`, log in with any user name and your `ADMIN_PASSWORD`.
2. **Add a printer.** The next screen shows **Server URL, Printer ID and Bridge key** once. Type these into
   the Print Bridge app on the phone and press **Start bridge**. Use the Mac's Wi-Fi IP (not `localhost`) as
   `PUBLIC_URL` so the phone can reach it.
3. Open **QR poster**, print it, and stick it next to the printer.
4. Scan the QR with any phone, upload, pay (test mode asks you to confirm a simulated payment), and the page
   prints.

`npm test` runs the end-to-end tests: upload, pricing, payment, bridge hand-off, failures, refunds and admin.

## Customer flow and safety rules

- **Payment is refused when the printer is offline or reports paper out or a jam**, so nobody pays for nothing.
- Payment is trusted only after the server checks Razorpay's signature **and** asks Razorpay for the payment.
  A webhook backs this up if the customer's phone closes mid-payment.
- A paid job goes to the bridge **once only**, so nothing prints twice.
- Automatic full refund when:
  - the printer reports a failure; or
  - a paid job isn't collected within **20 minutes** because the printer is offline.
- A job handed to the bridge with no result for **30 minutes** is marked **stuck**. It may have printed, so
  you decide in admin and can press **Refund**.
- Files are deleted when printed, failed, or left unpaid for 60 minutes. Only order records are kept.

## Direct UPI payments (no gateway, no fee)

Set `PAYMENT_MODE=upi`, `UPI_ID` and `UPI_NAME` in `.env`. The flow:

1. Each order gets a reference like `QP7K2M9X` and an amount that no other waiting order has. If ₹6.00 is
   already waiting, the next order is ₹6.01, so the extra is at most 99 paise.
2. The customer taps **Open UPI app to pay**, or scans the QR from another phone, and pays your UPI ID.
3. The phone that has your shop's UPI app runs Print Bridge with **Payment listener** on. It forwards the
   "₹6.01 received" notification, signed in with its bridge key.
4. The server marks the order paid only if the amount matches exactly (and the reference, when the
   notification shows it). Then it prints as usual.

How this differs from the FreePaymentGateway repo it is based on, which had holes that would allow free
prints:
- **Only a registered phone can report a payment.** The repo's webhook was open to anyone, so a customer
  could post their own order reference and mark it paid.
- **The amount must match exactly.** The repo ignored the amount, so paying ₹1 with the right note would have
  counted.
- **A repeated notification is ignored.**
- **No code was copied.** The repo has no licence; this is a separate implementation of the same idea.

Limits to know about:
- **No automatic refunds.** A failed print becomes **Refunds owed** in admin. The customer types their UPI ID
  on the status page, and you send the money back and press **Mark refunded**.
- **The listener phone must stay on, online, and logged in to your UPI app.** If its notifications stop,
  orders are not marked paid; admin warns when no notification has arrived for 24 hours.
- **App behaviour varies.** Some UPI apps, especially Google Pay, may refuse a payment link to a personal
  (non-merchant) UPI ID, or hide the amount in the notification. Test with the apps your customers use.
  A merchant UPI ID (PhonePe Business, Paytm for Business, GPay for Business) is more reliable.
- **Taking business payments on a personal UPI ID** can break your bank's or the UPI app's terms. Use a
  business or merchant UPI ID.
- **Watch the "UPI notifications" table in admin** during the first days. It shows each notification exactly
  as the phone saw it, and why it did or didn't match.

## Hosting on Vercel

Vercel keeps no files between requests, so on Vercel the app uses:
- **Turso** for the database. It is SQLite-compatible, with a free tier.
- **Vercel Blob** for print files, as a private store.

On your Mac it still uses `data/`.

1. **Project root:** Vercel → your project → Settings → Build and Deployment → **Root Directory = `web`**.
2. **Database:**
   - Go to https://turso.tech, sign up and create a database; pick the Mumbai region if offered.
   - Copy its **URL** (`libsql://…`) and create a **token**.
   - Alternatively, use Vercel → Integrations → Marketplace → **Turso**, which adds the variables for you.
3. **Files:** Vercel → Storage → Create → **Blob**, access **Private**, connected to this project. Vercel adds
   `BLOB_READ_WRITE_TOKEN`.
4. **Environment variables** (Settings → Environment Variables):
   - `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`
   - `ADMIN_PASSWORD` (a strong one)
   - `PAYMENT_MODE=upi`, `UPI_ID`, `UPI_NAME`, `SHOP_NAME`
   - `PUBLIC_URL=https://<your-project>.vercel.app`, or your own domain
5. **Redeploy.** Open the site's home page: it lists anything still missing, or says it's ready.

Limits on Vercel:
- **Uploads:** up to **4 MB in total** per order.
- **Job checks:** the phone checks for jobs every ~8 seconds, so printing starts a few seconds after payment.
- **Cleanup** runs when the bridge phones send their 30-second heartbeats, so no cron job is needed.

## Going live

1. **Razorpay** (cards, net banking, wallets and any UPI app; works next to direct UPI)
   - With both `UPI_ID` and the Razorpay keys set, customers choose: "UPI app" (no fee) or
     "Card · UPI · Net banking" (Razorpay). `PAYMENT_MODE=upi`, `razorpay` or `both` forces one;
     leave it unset to offer every method that is set up.
   - Set `CONTACT_EMAIL`, `CONTACT_PHONE`, `SHOP_ADDRESS` (and `BUSINESS_NAME` if the legal name differs
     from `SHOP_NAME`). They appear on `/terms`, `/refunds`, `/privacy` and `/contact`, which Razorpay
     checks before activating the account. Give Razorpay those four links.
   - A Razorpay payment for an order that was already paid by UPI is refunded automatically.
   - Create an account and finish KYC.
   - Enable **automatic capture** of payments.
   - Put the API keys in `.env`: `rzp_test_…` first, `rzp_live_…` when ready.
   - Add a webhook to `https://<your-domain>/api/razorpay/webhook` with the events `payment.captured` and
     `order.paid`, and put its secret in `RAZORPAY_WEBHOOK_SECRET`.
   - Set `DEV_FAKE_PAYMENTS=0`.
   - Razorpay usually wants terms, privacy, refund and contact pages on your site before approving live mode.
2. **Hosting**
   - Any always-on Node host with a **persistent disk** for `data/`: a small VPS or a Render, Railway or
     Fly.io service with a volume.
   - Put it behind **HTTPS**; Razorpay checkout requires it for live payments.
   - Set `PUBLIC_URL` to that https address **before** printing QR posters, because the QR contains it.
3. **Backups:** copy `data/print.db` daily. Print files don't need a backup.

## Files

| File | What it does |
|---|---|
| `src/server.js` | Starts the app, security headers, routes |
| `src/customer.js` | Upload, options, price, Razorpay order, verify, webhook, status |
| `src/bridge.js` | API for the phone app (see `../API.md`) |
| `src/admin.js` | Admin: earnings, printers, prices, bridge keys, QR poster, refunds |
| `src/lifecycle.js` | Paid → printed/refunded rules and the cleanup timer |
| `src/pdf.js` | Combines PDFs and photos into one A4 PDF, picks pages |
| `src/payments.js` | Razorpay REST calls and signature checks |
| `src/upi.js` | Direct UPI: unique amounts, pay links, reading payment notifications |
| `src/db.js` | SQLite tables for printers and jobs |
| `public/` | The customer page |

## Not done yet

- Word, Excel and other office files: only PDF, JPG and PNG are accepted for now.
- Customer receipts by SMS or email, and a page in admin to see one customer's past orders.
- Terms, privacy and refund pages (needed for Razorpay live mode).
