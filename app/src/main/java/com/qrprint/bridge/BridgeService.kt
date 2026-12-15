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
import android.os.Handler
import android.os.IBinder
import android.os.Looper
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
 *
 * It heals itself: a watchdog restarts any worker that died, every loop wakes as soon as Wi-Fi or
 * the internet is back ([Wake]), jobs wait for the printer instead of failing, and results that
 * could not be sent while offline are kept and sent later.
 */
class BridgeService : Service() {
    @Volatile private var running = false
    private var jobThread: Thread? = null
    private var beatThread: Thread? = null
    private var payThread: Thread? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private lateinit var settings: Settings
    private val main = Handler(Looper.getMainLooper())
    /** Set by the heartbeat: jobs are only collected while the printer can print them. */
    @Volatile private var printerReady = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        settings = Settings(this)
        createChannel()
        Net.init(this)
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
            startWorkers()
            main.postDelayed(watchdog, 60_000)
            KeepAlive.schedule(this)
            BridgeStatus.log("Bridge started")
        } else {
            startWorkers() // started again (keep-alive alarm, app opened): revive anything that died
        }
        // If Android ever kills the service, ask it to start us again.
        return START_STICKY
    }

    /** Starts any of the three workers that isn't running. */
    @Synchronized private fun startWorkers() {
        if (!running) return
        fun alive(t: Thread?) = t?.isAlive == true
        if (!alive(jobThread)) {
            if (jobThread != null) BridgeStatus.log("Job worker had stopped — restarted it")
            jobThread = Thread(::jobLoop, "bridge-jobs").apply { start() }
        }
        if (!alive(beatThread)) {
            if (beatThread != null) BridgeStatus.log("Printer check had stopped — restarted it")
            beatThread = Thread(::heartbeatLoop, "bridge-heartbeat").apply { start() }
        }
        if (!alive(payThread)) {
            if (payThread != null) BridgeStatus.log("Payment check had stopped — restarted it")
            payThread = Thread(::paymentLoop, "bridge-payments").apply { start() }
        }
    }

    /** Every minute: restart any worker that died, so the bridge never needs a manual restart. */
    private val watchdog = object : Runnable {
        override fun run() {
            if (!running) return
            startWorkers()
            main.postDelayed(this, 60_000)
        }
    }

    override fun onDestroy() {
        running = false
        main.removeCallbacks(watchdog)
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
        var backoff = 3_000L

        while (running) {
            try {
                // Results that could not be sent while offline go first (they decide refunds).
                flushReports(server)
                // Leave paid jobs on the server while the printer is off or out of paper:
                // they are collected the moment it is ready again (the server refunds after 20 min).
                if (!printerReady) {
                    status("Waiting for the printer")
                    if (!sleepQuietly(5_000L)) return
                    continue
                }
                status("Waiting for jobs")
                val job = server.nextJob()
                backoff = 3_000L
                if (job == null) continue
                handle(job, server, engine, work)
            } catch (e: InterruptedException) {
                return
            } catch (e: Throwable) { // also errors like out-of-memory: the worker must keep going
                status("Server not reachable — retrying")
                BridgeStatus.log("Server: ${e.message ?: e.javaClass.simpleName}")
                if (!sleepQuietly(backoff)) return
                backoff = (backoff * 2).coerceAtMost(30_000L)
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
            downloadWithRetry(server, job, pdf)
            // If the printer goes off mid-way, wait up to 12 min for it (the server flags a job after 30).
            engine.print(pdf, job.name, job.copies, job.color, job.paper,
                progress = { stage, part, parts, note -> Live.stage(job.id, stage, part, parts, note) },
                waitForPrinterMs = 12 * 60_000L) { BridgeStatus.log(it) }
            reportWithRetry(server, job.id, "done", "")
            Live.stage(job.id, Stage.DONE)
            BridgeStatus.log("Job ${job.id} printed")
            refreshToday(server)
        } catch (e: InterruptedException) {
            throw e
        } catch (e: Throwable) {
            val why = e.message ?: e.javaClass.simpleName
            BridgeStatus.log("Job ${job.id} failed: $why")
            Live.stage(job.id, Stage.FAILED, note = why)
            reportWithRetry(server, job.id, "failed", why)
        } finally {
            pdf.delete()
        }
    }

    /** The file can fail to download during a Wi-Fi drop: keep trying for up to 5 minutes. */
    private fun downloadWithRetry(server: ServerClient, job: ServerJob, into: File) {
        val deadline = System.currentTimeMillis() + 5 * 60_000L
        var wait = 3_000L
        while (true) {
            try { server.download(job, into); return } catch (e: Exception) {
                if (e is ServerException || System.currentTimeMillis() + wait > deadline) throw e
                BridgeStatus.log("Download interrupted (${e.message}) — trying again")
                if (!sleepQuietly(wait)) throw InterruptedException()
                wait = (wait * 2).coerceAtMost(30_000L)
            }
        }
    }

    /**
     * The final result matters (it decides refunds). Tries a few times now; if the phone is
     * offline, the result is saved and sent as soon as the server can be reached again.
     */
    private fun reportWithRetry(server: ServerClient, id: String, state: String, message: String) {
        repeat(3) { attempt ->
            try { server.reportJob(id, state, message); return } catch (e: Exception) {
                BridgeStatus.log("Could not report job $id ($state), try ${attempt + 1}: ${e.message}")
                if (!sleepQuietly(3_000L * (attempt + 1))) return@repeat
            }
        }
        settings.addPendingReport(id, state, message)
        BridgeStatus.log("Saved the result of job $id — it will be sent when the internet is back")
    }

    private fun flushReports(server: ServerClient) {
        for (r in settings.pendingReports()) {
            server.reportJob(r.id, r.state, r.message) // throws while still offline: kept for next time
            settings.removePendingReport(r.id)
            BridgeStatus.log("Sent the saved result of job ${r.id} (${r.state}) ✓")
        }
    }

    private fun heartbeatLoop() {
        val server = ServerClient(settings)
        val recovery = PrinterRecovery(this, settings)
        var unreachableSince = 0L
        var lastSearch = 0L
        var lastBeat = 0L
        var lastSentReady: Boolean? = null
        while (running) try {
            var info: PrinterInfo? = null
            var error: String? = null
            try {
                info = settings.ippClient().getPrinterInfo()
            } catch (e: Exception) {
                error = "Printer not reachable: ${e.message}"
            }
            val now = System.currentTimeMillis()
            if (info != null) {
                if (unreachableSince != 0L) BridgeStatus.log("Printer is reachable again ✓")
                unreachableSince = 0L
                rememberIdentity(info)
            } else {
                if (unreachableSince == 0L) {
                    unreachableSince = now
                    BridgeStatus.log("Printer not reachable — checking again every 10 s")
                }
                // Gone for 30 s: it may be back with a new IP address (power cut, router/hotspot restart).
                if (now - unreachableSince >= 30_000L && now - lastSearch >= 60_000L) {
                    lastSearch = now
                    info = searchForPrinter(recovery)
                    if (info != null) { error = null; unreachableSince = 0L }
                }
            }
            val ready = info?.ready == true
            if (ready && !printerReady) Wake.poke() // let the job worker collect waiting jobs now
            printerReady = ready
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
            // Tell the server every 30 s, and at once when the printer comes or goes, so customers
            // can order again straight away. A failed send is retried on the next round.
            if (now - lastBeat >= 25_000L || ready != lastSentReady) {
                try { server.heartbeat(info, error); lastBeat = now; lastSentReady = ready }
                catch (e: Exception) { /* job loop already logs server problems */ }
            }
            // Check often while something is wrong, so recovery is quick.
            val next = if (info == null || lastBeat != now) 10_000L else 30_000L
            if (!sleepQuietly(next)) return
        } catch (e: Throwable) {
            if (e is InterruptedException) return
            BridgeStatus.log("Printer check error: ${e.message ?: e.javaClass.simpleName}")
            if (!sleepQuietly(10_000L)) return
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
            } catch (e: InterruptedException) {
                return
            } catch (e: Throwable) {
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

    /** Sleeps, but wakes early when Wi-Fi or the internet comes back. False = stopping. */
    private fun sleepQuietly(ms: Long): Boolean = running && Wake.sleep(ms)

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
            KeepAlive.cancel(context)
            context.stopService(Intent(context, BridgeService::class.java))
        }
    }
}
