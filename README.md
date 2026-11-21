# QR Print Bridge (Android)

Runs on an old Android phone next to the printer. It waits for **paid** print jobs from your web app's
server and sends them straight to the Wi-Fi printer, with no print screen and nobody touching the phone.

```
customer pays → server marks job paid → bridge phone downloads the PDF
  → sends it to the printer over Wi-Fi (IPP) → printer prints → bridge reports "done"
```

## How it prints without a tap

The app speaks **IPP**, the same protocol Mopria uses underneath, directly to the printer at
`ipp://<printer-ip>:631/ipp/print`. It asks the printer which formats it accepts and sends:

1. the PDF as it is, if the printer reads PDF;
2. otherwise **PWG Raster**, which every Mopria-certified printer (like the Epson L3150) must accept,
   rendered on the phone 128 rows at a time so old phones don't run out of memory;
3. otherwise one JPEG per page.

It then waits until the printer reports the job **completed** before telling the server `done`.

## Files

| File | What it does |
|---|---|
| `Ipp.kt` | IPP client: printer status, send job, job state |
| `PrinterFinder.kt` | Finds printers on the Wi-Fi (`_ipp._tcp` mDNS) |
| `PwgRaster.kt` | PWG Raster encoder |
| `DocumentConverter.kt` | PDF → PDF / PWG Raster / JPEG for the printer |
| `PrintEngine.kt` | Print one PDF and wait for completion |
| `ServerClient.kt` | Talks to your server (see `API.md`) |
| `BridgeService.kt` | Always-on foreground service: job loop + 30 s heartbeat |
| `BootReceiver.kt` | Starts the bridge again after a reboot |
| `MainActivity.kt` | One-time setup screen with **Print test page** |
| `mock-server/server.js` | Stand-in server for testing on your Mac |

## Build

Needs JDK 17 and the Android SDK (platform 35):

```bash
./gradlew assembleDebug
```

The APK is at `app/build/outputs/apk/debug/app-debug.apk`. Copy it to the phone and install it
(allow "install unknown apps" for your file manager).

## Test, in this order

1. **Printer alone.** Phone and printer on the same Wi-Fi. Open the app → **Find printer on Wi-Fi**
   (or type the printer's IP) → **Check printer** → **Print test page**.
   If the page prints, silent printing works on your printer.
2. **With the mock server.** On the Mac: `node mock-server/server.js`. In the app enter the printed
   Server URL, Printer ID `printer-1`, key `test-key` → **Start bridge**. Drop a PDF into
   `mock-server/inbox/` (name it `x__copies-2__color.pdf` for 2 colour copies). Watch
   `http://<mac-ip>:8080/` in a browser.
3. **Screen off.** Lock the phone, leave it on charge for an hour, drop another PDF. It should still print.

## Keeping it alive

- Keep the phone **on the charger**.
- Press **Allow running in background (battery)**.
- On Xiaomi, Oppo, Vivo, Realme and Samsung, open the app settings and allow **auto-start** and
  **no battery restrictions**.
- Keep Wi-Fi on during sleep (Wi-Fi settings → advanced, on older phones).
- Give the printer a fixed IP in the router, so its address never changes.

## Not done yet

- Push wake-up (Firebase) as a backup to long polling.
- HTTPS certificate pinning and a way to register a phone from a QR code instead of typing the key.
- See `web/` for the server, customer page and admin.
