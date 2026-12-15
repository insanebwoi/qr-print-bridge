package com.qrprint.bridge

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Paint
import android.graphics.pdf.PdfDocument
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings as AndroidSettings
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * One-time setup screen. After Start is pressed nobody needs to open this again:
 * the service keeps running with the screen off and comes back after a reboot.
 */
class MainActivity : Activity() {
    private lateinit var settings: Settings
    private lateinit var serverUrl: EditText
    private lateinit var printerId: EditText
    private lateinit var bridgeKey: EditText
    private lateinit var printerHost: EditText
    private lateinit var printerPort: EditText
    private lateinit var printerPath: EditText
    private lateinit var headline: TextView
    private lateinit var logView: TextView
    private lateinit var startStop: Button
    private lateinit var upiOn: CheckBox
    private lateinit var upiPackages: EditText
    private lateinit var upiStatus: TextView
    private lateinit var popupOn: CheckBox
    private lateinit var ringOn: CheckBox
    private lateinit var fullOn: CheckBox
    private lateinit var popupStatus: TextView
    private val refresh: () -> Unit = { render() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = Settings(this)
        Net.init(this)
        setContentView(buildLayout())
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        applySetup(intent?.dataString, fromLink = true)
    }

    // Opened from the setup QR by the phone's own camera app (qrprintbridge://setup?...).
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        applySetup(intent.dataString, fromLink = true)
    }

    // ── Setup by QR: admin shows a QR with server URL, printer ID and key ──
    private fun scanSetupQr() {
        val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        runCatching {
            GmsBarcodeScanning.getClient(this, options).startScan()
                .addOnSuccessListener { applySetup(it.rawValue, fromLink = false) }
                .addOnFailureListener { e ->
                    // Phones without Google Play services: paste the code instead.
                    BridgeStatus.log("QR scanner not available: ${e.message}")
                    pasteSetupCode()
                }
        }.onFailure { pasteSetupCode() }
    }

    private fun pasteSetupCode() {
        val input = EditText(this).apply { hint = "qrprintbridge://setup?…"; isSingleLine = false }
        AlertDialog.Builder(this)
            .setTitle("Paste setup code")
            .setMessage("The QR scanner isn't available on this phone. In admin, long-press the setup QR link or copy the three values by hand.")
            .setView(input)
            .setPositiveButton("Use") { _, _ -> applySetup(input.text.toString(), fromLink = false) }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun applySetup(text: String?, fromLink: Boolean) {
        if (text.isNullOrBlank()) return
        val code = SetupCode.parse(text)
        if (code == null) {
            if (!fromLink) Toast.makeText(this, "That isn't a Print Bridge setup QR. Open admin → Phone setup QR.", Toast.LENGTH_LONG).show()
            return
        }
        val apply = {
            serverUrl.setText(code.server); printerId.setText(code.printerId); bridgeKey.setText(code.key)
            save()
            BridgeStatus.log("Setup loaded from QR: ${code.printerId} on ${code.server}")
            Toast.makeText(this, "Server set up ✓ Now find the printer and press Start bridge.", Toast.LENGTH_LONG).show()
            render()
        }
        val changing = settings.printerId.isNotBlank() && settings.printerId != code.printerId
        if (changing) {
            AlertDialog.Builder(this)
                .setTitle("Switch printer?")
                .setMessage("This phone is set up for ${settings.printerId}. Use ${code.printerId} instead?")
                .setPositiveButton("Switch") { _, _ -> apply() }
                .setNegativeButton("Cancel", null)
                .show()
        } else apply()
    }

    override fun onResume() {
        super.onResume(); BridgeStatus.listen(refresh); showPrinterAddress(); render()
        if (settings.running) FloatingBubble.refresh(this) // permission may have just been given
    }

    // The bridge may move the printer to a new address by itself (after a power cut), so the
    // address boxes are refreshed from settings, and only saved back when the owner edited them.
    private var shownAddress = Triple("", 631, "")
    private fun showPrinterAddress() {
        shownAddress = Triple(settings.printerHost, settings.printerPort, settings.printerPath)
        printerHost.setText(shownAddress.first); printerPort.setText(shownAddress.second.toString()); printerPath.setText(shownAddress.third)
    }
    override fun onPause() { BridgeStatus.unlisten(refresh); save(); super.onPause() }

    private fun buildLayout(): View {
        val pad = (16 * resources.displayMetrics.density).toInt()
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }

        fun title(t: String) = TextView(this).apply {
            text = t; textSize = 17f; setTextColor(Color.BLACK); setPadding(0, pad, 0, pad / 3)
        }.also { col.addView(it) }
        fun field(hint: String, value: String, type: Int = InputType.TYPE_CLASS_TEXT) = EditText(this).apply {
            this.hint = hint; setText(value); inputType = type; isSingleLine = true
        }.also { col.addView(it) }
        fun button(t: String, onClick: () -> Unit) = Button(this).apply {
            text = t; setOnClickListener { onClick() }
        }.also { col.addView(it) }

        headline = TextView(this).apply { textSize = 20f; setTextColor(Color.BLACK) }.also { col.addView(it) }
        button("All prints & payments") { startActivity(Intent(this, OrdersActivity::class.java)) }

        title("1. Printer (same Wi-Fi as this phone)")
        printerHost = field("Printer IP address, e.g. 192.168.1.50", settings.printerHost)
        printerPort = field("Port", settings.printerPort.toString(), InputType.TYPE_CLASS_NUMBER)
        printerPath = field("Path", settings.printerPath)
        button("Find printer on Wi-Fi") { findPrinter() }
        button("Check printer") { checkPrinter() }
        button("Print test page (QR poster)") { testPrint() }

        title("2. Server")
        button("Scan setup QR (from admin)") { scanSetupQr() }
        serverUrl = field("Server URL, e.g. https://yourapp.in", settings.serverUrl, InputType.TYPE_TEXT_VARIATION_URI)
        printerId = field("Printer ID", settings.printerId)
        bridgeKey = field("Bridge key", settings.bridgeKey, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)

        title("3. Keep it running with the screen off")
        button("Allow running in background (battery)") { askBatteryExemption() }
        button("Open app settings (auto-start on Xiaomi/Oppo/Vivo)") {
            startActivity(Intent(AndroidSettings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }

        title("Pop-ups & order alerts")
        TextView(this).apply {
            text = "A new order rings like a delivery app until you answer, wakes a locked phone with a full-screen " +
                "order screen, and pops up a card over any app (even Google Pay) with ✓ Received / Not received. " +
                "A floating bubble shows the printer's state; drag it to ✕ to hide it."
            textSize = 13f
        }.also { col.addView(it) }
        popupOn = CheckBox(this).apply { text = "Floating bubble & pop-up over other apps"; isChecked = settings.floatingPopup }.also { col.addView(it) }
        button("Allow \"Display over other apps\"") {
            runCatching { startActivity(Intent(AndroidSettings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))) }
                .onFailure { startActivity(Intent(AndroidSettings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }
        }
        ringOn = CheckBox(this).apply { text = "Keep ringing until I answer"; isChecked = settings.ringUntilAnswered }.also { col.addView(it) }
        fullOn = CheckBox(this).apply { text = "Full-screen order alert when the phone is locked"; isChecked = settings.fullScreenAlerts }.also { col.addView(it) }
        if (Build.VERSION.SDK_INT >= 34) button("Allow full-screen alerts") {
            runCatching { startActivity(Intent(AndroidSettings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:$packageName"))) }
        }
        button("Order sound & notification settings") {
            if (Build.VERSION.SDK_INT >= 26) startActivity(Intent(AndroidSettings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(AndroidSettings.EXTRA_APP_PACKAGE, packageName))
        }
        popupStatus = TextView(this).apply { textSize = 13f }.also { col.addView(it) }
        button("▶ Try a demo order") { demoOrder() }
        listOf(popupOn, ringOn, fullOn).forEach { it.setOnCheckedChangeListener { _, _ -> save(); FloatingBubble.refresh(this); render() } }

        title("Payment listener (direct UPI, optional)")
        TextView(this).apply {
            text = "Turn this on only on the phone that has your shop's UPI app (Google Pay / PhonePe / Paytm) " +
                "that receives customer payments. It reads only \"money received\" notifications from the apps below."
            textSize = 13f
        }.also { col.addView(it) }
        upiOn = CheckBox(this).apply { text = "Read UPI payment notifications"; isChecked = settings.upiListener }
            .also { col.addView(it) }
        upiPackages = EditText(this).apply {
            hint = "UPI app package names"; setText(settings.upiPackages); textSize = 12f
        }.also { col.addView(it) }
        button("Allow notification access") {
            runCatching { startActivity(Intent(AndroidSettings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
            Toast.makeText(this, "Turn on \"Print Bridge payment listener\". On Android 13+, if it is greyed out: App info → ⋮ → Allow restricted settings.", Toast.LENGTH_LONG).show()
        }
        upiStatus = TextView(this).also { col.addView(it) }
        upiOn.setOnCheckedChangeListener { _, _ -> save(); render() }

        title("4. Start")
        startStop = button("Start bridge") { toggle() }

        title("Log")
        logView = TextView(this).apply { textSize = 12f; setTextIsSelectable(true) }.also { col.addView(it) }

        return ScrollView(this).apply { addView(col) }
    }

    private fun render() {
        // The bridge found the printer at a new address: show it (unless the owner is typing one).
        val saved = Triple(settings.printerHost, settings.printerPort, settings.printerPath)
        if (saved != shownAddress && !printerHost.hasFocus() && !printerPort.hasFocus() && !printerPath.hasFocus()) showPrinterAddress()
        headline.text = if (settings.running) "● ${BridgeStatus.headline}" else "○ Bridge stopped"
        startStop.text = if (settings.running) "Stop bridge" else "Start bridge"
        logView.text = BridgeStatus.logText()
        val nm = getSystemService(android.app.NotificationManager::class.java)
        popupStatus.text = listOfNotNull(
            if (!popupOn.isChecked) "Pop-up is off" else if (!FloatingBubble.allowed(this)) "⚠ Allow \"Display over other apps\" for the pop-up" else "✓ Pop-up on",
            if (fullOn.isChecked && Build.VERSION.SDK_INT >= 34 && !nm.canUseFullScreenIntent()) "⚠ Allow full-screen alerts" else null,
            if (Build.VERSION.SDK_INT >= 24 && !nm.areNotificationsEnabled()) "⚠ Notifications are off for this app" else null,
        ).joinToString("\n")
        upiStatus.text = when {
            !upiOn.isChecked -> "Payment listener is off"
            !UpiListenerService.hasAccess(this) -> "⚠ Notification access not allowed yet"
            !settings.hasServer -> "⚠ Fill in the server fields"
            else -> "✓ Listening for UPI payments"
        }
    }

    private fun save() {
        val typed = Triple(printerHost.text.toString().trim(), printerPort.text.toString().toIntOrNull() ?: 631, printerPath.text.toString().trim())
        if (typed != shownAddress) {
            settings.printerHost = typed.first; settings.printerPort = typed.second; settings.printerPath = typed.third
            shownAddress = Triple(settings.printerHost, settings.printerPort, settings.printerPath)
        }
        settings.serverUrl = serverUrl.text.toString()
        settings.printerId = printerId.text.toString()
        settings.bridgeKey = bridgeKey.text.toString()
        settings.upiListener = upiOn.isChecked
        settings.floatingPopup = popupOn.isChecked
        settings.ringUntilAnswered = ringOn.isChecked
        settings.fullScreenAlerts = fullOn.isChecked
        settings.upiPackages = upiPackages.text.toString()
    }

    private fun background(label: String, work: () -> String) {
        save()
        BridgeStatus.log("$label…")
        Thread {
            val msg = try { work() } catch (e: Exception) { "$label failed: ${e.message}" }
            BridgeStatus.log(msg)
            runOnUiThread { Toast.makeText(this, msg, Toast.LENGTH_LONG).show() }
        }.start()
    }

    private fun findPrinter() {
        BridgeStatus.log("Searching for printers…")
        PrinterFinder(this).find { list ->
            if (list.isEmpty()) {
                BridgeStatus.log("No printer found. Check it is on and on the same Wi-Fi, or type its IP address.")
                return@find
            }
            val names = list.map { "${it.name}\n${it.host}:${it.port}/${it.path}" }.toTypedArray()
            AlertDialog.Builder(this).setTitle("Choose printer").setItems(names) { _, i ->
                val p = list[i]
                printerHost.setText(p.host); printerPort.setText(p.port.toString()); printerPath.setText(p.path)
                save()
                // A different printer was chosen: forget the old one's identity; the next check saves the new one.
                if (p.uuid.isBlank() || PrinterIdentity.normUuid(p.uuid) != PrinterIdentity.normUuid(settings.printerUuid)) {
                    settings.printerUuid = p.uuid; settings.printerName = ""
                }
                BridgeStatus.log("Selected ${p.name} at ${p.host}")
            }.show()
        }
    }

    private fun checkPrinter() = background("Checking printer") {
        val info = settings.ippClient().getPrinterInfo()
        if (info.uuid.isNotBlank()) settings.printerUuid = info.uuid
        settings.printerName = info.name
        buildString {
            append("${info.name}: ")
            append(if (info.ready) "READY" else "NOT READY (${info.blockingReasons.joinToString()})")
            append("\nFormats: ${info.formats.joinToString()}")
            append("\nColour modes: ${info.colorModes.joinToString()}")
            if (info.reasons.isNotEmpty()) append("\nAlerts: ${info.reasons.joinToString()}")
            append("\nInk: ")
            append(if (info.markers.isEmpty()) "this printer does not report ink levels"
                else info.markers.joinToString { "${it.name} ${if (it.level >= 0) "${it.level}%" else "unknown"}" })
        }
    }

    private fun testPrint() = background("Test print") {
        val dir = File(cacheDir, "test").apply { mkdirs() }
        val pdf = File(dir, "test-page.pdf")
        // Best test: print this printer's own QR poster from the server. That checks the server,
        // the key and the printer together, and the page is the poster to stick next to the printer.
        val poster = try {
            ServerClient(settings).downloadTestPage(pdf); true
        } catch (e: Exception) {
            BridgeStatus.log("Server poster not available (${e.message}), printing a plain test page")
            writeTestPage(pdf); false
        }
        try {
            PrintEngine(settings, dir).print(pdf, if (poster) "QR poster" else "Bridge test page", 1, false) { BridgeStatus.log(it) }
        } finally {
            pdf.delete()
        }
        if (poster) "QR poster printed — stick it next to the printer" else "Test page printed (server not reached, so no QR poster)"
    }

    /** A one-page A4 PDF made on the phone, so the printer can be tested without any server. */
    private fun writeTestPage(file: File) {
        val doc = PdfDocument()
        val page = doc.startPage(PdfDocument.PageInfo.Builder(595, 842, 1).create())
        val c = page.canvas
        val p = Paint().apply { isAntiAlias = true; color = Color.BLACK }
        p.textSize = 30f; c.drawText("QR Print Bridge — test page", 48f, 90f, p)
        p.textSize = 14f
        c.drawText("Printed automatically from the bridge phone, with no print screen.", 48f, 125f, p)
        c.drawText("Time: " + SimpleDateFormat("dd MMM yyyy, HH:mm:ss", Locale.US).format(Date()), 48f, 150f, p)
        c.drawText("Printer: ${settings.printerHost}:${settings.printerPort}/${settings.printerPath}", 48f, 172f, p)
        p.style = Paint.Style.STROKE; p.strokeWidth = 2f
        c.drawRect(24f, 24f, 571f, 818f, p) // border close to the page edge shows the printable area
        p.style = Paint.Style.FILL
        for (i in 0..9) { p.color = Color.rgb(i * 25, i * 25, i * 25); c.drawRect(48f + i * 48, 220f, 92f + i * 48, 264f, p) }
        doc.finishPage(page)
        file.outputStream().use { doc.writeTo(it) }
        doc.close()
    }

    /** A pretend customer paying ₹12, so the owner can see and hear every alert. Nothing reaches the server. */
    private fun demoOrder() {
        save()
        Live.init(this)
        FloatingBubble.refresh(this)
        Live.startDemo()
        Toast.makeText(this, if (FloatingBubble.allowed(this) && settings.floatingPopup)
            "Demo order: go to the home screen or lock the phone to see the alerts" else "Demo order sent — see the notification", Toast.LENGTH_LONG).show()
    }

    private fun askBatteryExemption() {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        if (pm.isIgnoringBatteryOptimizations(packageName)) {
            Toast.makeText(this, "Already allowed", Toast.LENGTH_SHORT).show(); return
        }
        runCatching {
            startActivity(Intent(AndroidSettings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        }.onFailure { startActivity(Intent(AndroidSettings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
    }

    private fun toggle() {
        save()
        if (settings.running) {
            BridgeService.stop(this)
        } else {
            if (!settings.hasPrinter || !settings.hasServer) {
                Toast.makeText(this, "Fill in the printer and all three server fields first", Toast.LENGTH_LONG).show()
                return
            }
            BridgeService.start(this)
        }
        render()
    }
}
