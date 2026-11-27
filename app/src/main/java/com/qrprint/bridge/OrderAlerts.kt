package com.qrprint.bridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat

/**
 * Food-delivery style alerts:
 *  - New order:   an order bell that keeps ringing until you answer, a countdown, big Received /
 *                 Not received buttons, and a full-screen "incoming order" screen on a locked phone.
 *  - Live order:  one silent notification per order that moves Paid → File → Printing → Done with a
 *                 progress bar (shown as a Live Update in the status bar on Android 16).
 *  - Done:        "Printed ✓ ₹12 earned".
 *  - Problems:    a loud alert when the printer runs out of paper, jams or goes offline, cleared when fixed.
 */
object OrderAlerts {
    const val RING = "order-ring-v1"
    private const val LIVE = "order-live-v1"
    private const val DONE = "order-done-v1"
    private const val PRINTER = "printer-alert-v1"
    private const val PRINTER_ID = 7
    private const val ORANGE = 0xFFF59E0B.toInt()
    private const val BLUE = 0xFF2563EB.toInt()
    private const val GREEN = 0xFF16A34A.toInt()
    private const val RED = 0xFFDC2626.toInt()

    fun bellUri(ctx: Context): Uri = Uri.parse("${ContentResolver.SCHEME_ANDROID_RESOURCE}://${ctx.packageName}/${R.raw.order_bell}")

    fun createChannels(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.deleteNotificationChannel("payments") // replaced by the order bell channel
        nm.createNotificationChannel(NotificationChannel(RING, "New orders (bell)", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Rings when a customer is paying, until you answer"
            setSound(bellUri(ctx), AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 400, 200, 400, 200, 800)
            enableLights(true); lightColor = ORANGE
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        })
        nm.createNotificationChannel(NotificationChannel(LIVE, "Live order tracking", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "Each order from paid to printed, with a progress bar"
            setSound(null, null); enableVibration(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        })
        nm.createNotificationChannel(NotificationChannel(DONE, "Printed orders", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "A short sound when an order has printed"
        })
        nm.createNotificationChannel(NotificationChannel(PRINTER, "Printer problems", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Out of paper, paper jam, ink, printer offline"
            enableVibration(true)
        })
    }

    private fun nm(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)
    private fun ringId(id: String) = PaymentAlerts.idFor(id)
    private fun liveId(id: String) = PaymentAlerts.idFor(id) + 0x20000000

    /** Called on the main thread for every change in [Live]. */
    fun onEvent(ctx: Context, e: LiveEvent, t: Track?) {
        createChannels(ctx)
        when (e) {
            LiveEvent.NEW_PAYMENT -> t?.let { ring(ctx, it) }
            LiveEvent.UPDATE -> t?.let {
                if (it.stage == Stage.PAYING) ring(ctx, it) // details changed; onlyAlertOnce keeps it quiet
                else { nm(ctx).cancel(ringId(it.id)); live(ctx, it) }
            }
            LiveEvent.DONE -> t?.let { nm(ctx).cancel(ringId(it.id)); nm(ctx).cancel(liveId(it.id)); done(ctx, it) }
            LiveEvent.FAILED -> t?.let { nm(ctx).cancel(ringId(it.id)); nm(ctx).cancel(liveId(it.id)); failed(ctx, it) }
            LiveEvent.GONE -> t?.let { nm(ctx).cancel(ringId(it.id)); nm(ctx).cancel(liveId(it.id)) }
            LiveEvent.PRINTER -> printer(ctx)
            LiveEvent.TODAY -> Unit
        }
    }

    private fun openApp(ctx: Context, req: Int, cls: Class<*>, id: String? = null): PendingIntent = PendingIntent.getActivity(
        ctx, req, Intent(ctx, cls).apply { if (id != null) putExtra("id", id); addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) },
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    // ── New order: the bell ──
    private fun ring(ctx: Context, t: Track) {
        val s = Settings(ctx)
        val title = "${t.amountLabel} incoming · ${t.shortRef}"
        val b = NotificationCompat.Builder(ctx, RING)
            .setSmallIcon(R.drawable.ic_print)
            .setColor(ORANGE)
            .setSubText(if (t.demo) "Demo order" else "New order")
            .setContentTitle(title)
            .setContentText("${t.summary} · check your UPI app")
            .setStyle(NotificationCompat.BigTextStyle().bigText(
                "${t.summary}\nCheck that ${t.amountLabel} arrived in your UPI app (reference ${t.shortRef}), then tap Received to print."))
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setSound(bellUri(ctx))
            .setVibrate(longArrayOf(0, 400, 200, 400, 200, 800))
            .setOnlyAlertOnce(true)
            .setOngoing(true) // stays until answered, like a delivery-partner order request
            .setAutoCancel(false)
            .setContentIntent(openApp(ctx, ringId(t.id), IncomingOrderActivity::class.java, t.id))
            .addAction(0, "✗ Not received", PaymentAlerts.answerIntent(ctx, t, false))
            .addAction(0, "✓ Received", PaymentAlerts.answerIntent(ctx, t, true))
        if (t.payExpires > System.currentTimeMillis()) {
            // Counts down to when the customer's payment screen closes.
            b.setWhen(t.payExpires).setShowWhen(true).setUsesChronometer(true).setChronometerCountDown(true)
                .setTimeoutAfter(t.payExpires - System.currentTimeMillis() + 60_000)
        }
        if (s.fullScreenAlerts) b.setFullScreenIntent(openApp(ctx, ringId(t.id) + 1, IncomingOrderActivity::class.java, t.id), true)
        val n = b.build()
        if (s.ringUntilAnswered) n.flags = n.flags or Notification.FLAG_INSISTENT
        nm(ctx).notify(ringId(t.id), n)
    }

    fun stopRing(ctx: Context, id: String) = nm(ctx).cancel(ringId(id))

    // ── Live order tracking ──
    private fun steps(t: Track): String {
        val now = t.stage.step
        fun dot(step: Int, name: String) = when {
            t.stage == Stage.FAILED && step == now -> "✗ $name"
            step < now || t.stage == Stage.DONE -> "✓ $name"
            step == now -> "● $name"
            else -> "○ $name"
        }
        return listOf(dot(1, "Paid"), dot(2, "File"), dot(3, "Printing"), dot(4, "Done")).joinToString("  ›  ")
    }

    private fun stageText(t: Track) = when (t.stage) {
        Stage.PRINTING -> if (t.parts > 1) "Printing part ${t.part} of ${t.parts}" else "Printing now"
        Stage.STOPPED -> "Printer stopped: ${t.note.ifEmpty { "check the printer" }}"
        else -> t.stage.label
    }

    private fun live(ctx: Context, t: Track) {
        val stopped = t.stage == Stage.STOPPED
        val b = NotificationCompat.Builder(ctx, LIVE)
            .setSmallIcon(R.drawable.ic_print)
            .setColor(if (stopped) RED else BLUE)
            .setSubText(if (t.demo) "Demo order" else "${t.amountLabel} · ${t.shortRef}")
            .setContentTitle(stageText(t))
            .setContentText(t.summary)
            .setStyle(NotificationCompat.BigTextStyle().bigText("${t.summary}\n${steps(t)}"))
            .setProgress(100, t.percent, t.stage == Stage.QUEUED)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setWhen(t.startedAt).setShowWhen(true).setUsesChronometer(true)
            .setContentIntent(openApp(ctx, liveId(t.id), OrdersActivity::class.java))
        // Android 16 "Live Updates": a chip in the status bar while the order is on its way.
        b.extras.putBoolean("android.requestPromotedOngoing", true)
        b.extras.putString("android.shortCriticalText", if (stopped) "Stopped" else if (t.stage == Stage.PRINTING) "Printing" else t.amountLabel)
        nm(ctx).notify(liveId(t.id), b.build())
    }

    private fun done(ctx: Context, t: Track) {
        val earned = if (t.amountLabel == "Free") "Free print" else "${t.amountLabel} earned"
        nm(ctx).notify(liveId(t.id) + 1, NotificationCompat.Builder(ctx, DONE)
            .setSmallIcon(R.drawable.ic_print)
            .setColor(GREEN)
            .setContentTitle("✓ Printed · $earned")
            .setContentText("${t.shortRef} · ${t.summary}${if (t.demo) " (demo)" else ""}")
            .setSubText(Live.todayText)
            .setAutoCancel(true)
            .setTimeoutAfter(5 * 60_000)
            .setContentIntent(openApp(ctx, liveId(t.id) + 1, OrdersActivity::class.java))
            .build())
    }

    private fun failed(ctx: Context, t: Track) {
        nm(ctx).notify(liveId(t.id) + 1, NotificationCompat.Builder(ctx, PRINTER)
            .setSmallIcon(R.drawable.ic_print)
            .setColor(RED)
            .setContentTitle("✗ Order ${t.shortRef} did not print")
            .setContentText(t.note.ifEmpty { "The customer will be refunded" })
            .setStyle(NotificationCompat.BigTextStyle().bigText("${t.summary}\n${t.note.ifEmpty { "Printing failed." }}\nOpen All prints to see the refund."))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openApp(ctx, liveId(t.id) + 1, OrdersActivity::class.java))
            .build())
    }

    // ── Printer problems ──
    private var lastProblem = ""

    private fun printer(ctx: Context) {
        if (Live.printerOk) {
            if (lastProblem.isNotEmpty()) {
                nm(ctx).notify(PRINTER_ID, NotificationCompat.Builder(ctx, DONE)
                    .setSmallIcon(R.drawable.ic_print).setColor(GREEN)
                    .setContentTitle("✓ Printer ready again")
                    .setContentText("Orders will print as normal")
                    .setAutoCancel(true).setTimeoutAfter(2 * 60_000).build())
            }
            lastProblem = ""
            return
        }
        if (Live.printerText == lastProblem) return
        lastProblem = Live.printerText
        nm(ctx).notify(PRINTER_ID, NotificationCompat.Builder(ctx, PRINTER)
            .setSmallIcon(R.drawable.ic_print)
            .setColor(RED)
            .setContentTitle("⚠ ${Live.printerText}")
            .setContentText("Customers can't print until this is fixed")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_ERROR)
            .setOngoing(true)
            .setContentIntent(openApp(ctx, PRINTER_ID, MainActivity::class.java))
            .build())
    }

    /** Printer alert codes (IPP) in plain words. */
    fun friendly(reasons: List<String>): String {
        val r = reasons.joinToString(" ")
        return when {
            "media-empty" in r || "media-needed" in r -> "Out of paper"
            "media-jam" in r || "jam" in r -> "Paper jam"
            "marker-supply-empty" in r -> "Ink empty"
            "door-open" in r || "cover-open" in r -> "Printer cover open"
            "offline" in r -> "Printer offline"
            "paused" in r -> "Printer paused"
            reasons.isEmpty() -> "Printer not ready"
            else -> "Printer: ${reasons.first().removeSuffix("-error").removeSuffix("-warning").replace('-', ' ')}"
        }
    }

}
