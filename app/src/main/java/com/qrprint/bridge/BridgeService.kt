package com.qrprint.bridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.io.File

/**
 * The always-on part of the bridge. It runs as a foreground service (the kind
 * with a permanent notification, like a music player) so Android keeps it
 * alive with the screen off. Two threads:
 *   - jobs:      waits for paid jobs from the server and prints them
 *   - heartbeat: every 30 s tells the server whether the printer is ready
 *   - payments:  every few seconds checks for customers on the UPI screen and rings (PaymentAlerts)
 */
class BridgeService : Service() {
    @Volatile private var running = false
    private var jobThread: Thread? = null
    private var beatThread: Thread? = null
    private var payThread: Thread? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private lateinit var settings: Settings

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        settings = Settings(this)
        createChannel()
        Live.init(this)
        OrderAlerts.createChannels(this)
        FloatingBubble.refresh(this) // floating bubble over other apps, if allowed
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification("Starting…"), type)

        if (!running) {
            running = true
            acquireLocks()
            jobThread = Thread(::jobLoop, "bridge-jobs").apply { start() }
            beatThread = Thread(::heartbeatLoop, "bridge-heartbeat").apply { start() }
            payThread = Thread(::paymentLoop, "bridge-payments").apply { start() }
            BridgeStatus.log("Bridge started")
        }
        // If Android ever kills the service, ask it to start us again.
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        jobThread?.interrupt(); beatThread?.interrupt(); payThread?.interrupt()
        releaseLocks()
        FloatingBubble.detach()
        BridgeStatus.setHeadline("Stopped")
        BridgeStatus.log("Bridge stopped")
        super.onDestroy()
    }

    private fun jobLoop() {
        val server = ServerClient(settings)
        val work = File(cacheDir, "jobs").apply { mkdirs() }
        // Leftovers from a crash or power cut are deleted on start.
        work.listFiles()?.forEach { it.delete() }
        val engine = PrintEngine(settings, work)
        var backoff = 5_000L

        while (running) {
            try {
                status("Waiting for jobs")
                val job = server.nextJob()
                backoff = 5_000L
                if (job == null) continue
                handle(job, server, engine, work)
            } catch (e: InterruptedException) {
                return
            } catch (e: Exception) {
                status("Server not reachable — retrying")
                BridgeStatus.log("Server: ${e.message}")
                sleepQuietly(backoff)
                backoff = (backoff * 2).coerceAtMost(60_000L)
            }
        }
    }

    private fun handle(job: ServerJob, server: ServerClient, engine: PrintEngine, work: File) {
        val pdf = File(work, "job-${job.id.filter { it.isLetterOrDigit() }}.pdf")
        BridgeStatus.log("Job ${job.id}: ${job.copies} cop${if (job.copies == 1) "y" else "ies"}, ${if (job.color) "colour" else "B&W"}, ${job.paper.label}")
        try {
            status("Printing job ${job.id}")
            Live.stage(job.id, Stage.DOWNLOADING, order = job.order)
            runCatching { server.reportJob(job.id, "printing") }
            server.download(job, pdf)
            engine.print(pdf, job.name, job.copies, job.color, job.paper,
                progress = { stage, part, parts, note -> Live.stage(job.id, stage, part, parts, note) }) { BridgeStatus.log(it) }
            reportWithRetry(server, job.id, "done", "")
            Live.stage(job.id, Stage.DONE)
            BridgeStatus.log("Job ${job.id} printed")
            refreshToday(server)
        } catch (e: InterruptedException) {
            throw e
        } catch (e: Exception) {
            BridgeStatus.log("Job ${job.id} failed: ${e.message}")
            Live.stage(job.id, Stage.FAILED, note = e.message ?: "error")
            reportWithRetry(server, job.id, "failed", e.message ?: "error")
        } finally {
            pdf.delete()
        }
    }

    /** The final result matters (it decides refunds), so keep trying for a while. */
    private fun reportWithRetry(server: ServerClient, id: String, state: String, message: String) {
        repeat(10) { attempt ->
            try { server.reportJob(id, state, message); return } catch (e: Exception) {
                BridgeStatus.log("Could not report job $id ($state), try ${attempt + 1}: ${e.message}")
                sleepQuietly(5_000L * (attempt + 1))
            }
        }
    }

    private fun heartbeatLoop() {
        val server = ServerClient(settings)
        val recovery = PrinterRecovery(this, settings)
        var unreachableSince = 0L
        var lastSearch = 0L
        while (running) {
            var info: PrinterInfo? = null
            var error: String? = null
            try {
                info = settings.ippClient().getPrinterInfo()
            } catch (e: Exception) {
                error = "Printer not reachable: ${e.message}"
            }
            val now = System.currentTimeMillis()
            if (info != null) {
                unreachableSince = 0L
                rememberIdentity(info)
            } else {
                if (unreachableSince == 0L) unreachableSince = now
                // Gone for a minute: it may be back with a new IP address (power cut, router/hotspot restart).
                if (now - unreachableSince >= 60_000L && now - lastSearch >= 120_000L) {
                    lastSearch = now
                    info = searchForPrinter(recovery)
                    if (info != null) { error = null; unreachableSince = 0L }
                }
            }
            val printerText = when {
                info == null -> "Printer not reachable"
                info.ready -> "Printer ready"
                else -> "Printer: ${info.blockingReasons.joinToString()}"
            }
            when {
                info == null -> Live.printer(false, "Printer not reachable")
                info.ready -> Live.printer(true, "Printer ready")
                else -> Live.printer(false, OrderAlerts.friendly(info.blockingReasons))
            }
            updateNotification("$printerText · ${Live.todayText}")
            try { server.heartbeat(info, error) } catch (e: Exception) { /* job loop already logs server problems */ }
            if (!sleepQuietly(30_000L)) return
        }
    }

    /** Rings for each customer waiting to pay; clears the alert once the order is paid or given up. */
    private fun paymentLoop() {
        val server = ServerClient(settings)
        val shown = mutableSetOf<String>()
        var rounds = 0
        while (running) {
            try {
                val pending = server.pendingPayments()
                val ids = pending.map { it.id }.toSet()
                for (o in pending) if (o.id !in shown) {
                    Live.payment(o) // bell, pop-up card, full-screen alert
                    BridgeStatus.log("Customer paying ₹${o.amountText} (${o.ref}) — waiting for you to confirm")
                    shown += o.id
                }
                for (gone in shown - ids) Live.paymentGone(gone)
                shown.retainAll(ids)
                if (rounds++ % 15 == 0) refreshToday(server) // about once a minute
            } catch (e: Exception) {
                // The job loop already reports server problems.
            }
            if (!sleepQuietly(4_000L)) return
        }
    }

    /** Today's printed orders and money, for the bubble and the notification. */
    private fun refreshToday(server: ServerClient) {
        runCatching {
            val start = java.util.Calendar.getInstance().apply {
                set(java.util.Calendar.HOUR_OF_DAY, 0); set(java.util.Calendar.MINUTE, 0)
                set(java.util.Calendar.SECOND, 0); set(java.util.Calendar.MILLISECOND, 0)
            }.timeInMillis
            val today = server.orders(200).first.filter { it.state == "done" && it.createdAt >= start }
            Live.today(today.size, today.sumOf { it.amount.toLong() })
        }
    }

    /** Saves who the printer is (unique ID and model), so it can be recognised at a new address. */
    private fun rememberIdentity(info: PrinterInfo) {
        if (info.uuid.isNotBlank() && settings.printerUuid.isBlank()) settings.printerUuid = info.uuid
        if (settings.printerName.isBlank()) settings.printerName = info.name
    }

    private fun searchForPrinter(recovery: PrinterRecovery): PrinterInfo? {
        BridgeStatus.log("Printer not reachable at ${settings.printerHost} — searching the network for it…")
        updateNotification("Searching for the printer…")
        val found = runCatching { recovery.find() }.getOrNull()
        if (found == null) {
            BridgeStatus.log("Printer not found on the network yet (is it switched on?). Will look again in 2 minutes.")
            return null
        }
        val old = settings.printerHost
        settings.printerHost = found.host
        settings.printerPort = found.port
        settings.printerPath = found.path
        BridgeStatus.log("Printer found again at its new address ${found.host} (was $old) ✓")
        return runCatching { settings.ippClient().getPrinterInfo() }.getOrNull()
    }

    private fun status(text: String) {
        BridgeStatus.setHeadline(text)
    }

    private fun sleepQuietly(ms: Long): Boolean = try { Thread.sleep(ms); true } catch (e: InterruptedException) { false }

    private fun acquireLocks() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "qrprint:bridge").apply {
            setReferenceCounted(false); acquire()
        }
        val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        @Suppress("DEPRECATION")
        wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "qrprint:bridge").apply {
            setReferenceCounted(false); acquire()
        }
    }

    private fun releaseLocks() {
        runCatching { wakeLock?.release() }
        runCatching { wifiLock?.release() }
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            val ch = NotificationChannel(CHANNEL, "Print bridge", NotificationManager.IMPORTANCE_LOW)
            ch.description = "Shows that the print bridge is running"
            (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(ch)
        }
    }

    private fun notification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_print)
            .setContentTitle("Print bridge running")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(open)
            .build()
    }

    private fun updateNotification(text: String) {
        (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIFICATION_ID, notification(text))
    }

    companion object {
        private const val CHANNEL = "bridge"
        private const val NOTIFICATION_ID = 1

        fun start(context: Context) {
            Settings(context).running = true
            ContextCompat.startForegroundService(context, Intent(context, BridgeService::class.java))
        }

        fun stop(context: Context) {
            Settings(context).running = false
            context.stopService(Intent(context, BridgeService::class.java))
        }
    }
}
