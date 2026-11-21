package com.qrprint.bridge

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationManagerCompat
import java.util.concurrent.Executors

/**
 * Direct UPI payments: watches for "money received" notifications from your UPI apps
 * (Google Pay, PhonePe, Paytm…) and forwards their text to the server, which decides
 * which order — if any — was paid.
 *
 * Only notifications from the apps listed in settings are read; everything else is ignored.
 * Android supplies the package name itself, so another app can't pretend to be Google Pay.
 */
class UpiListenerService : NotificationListenerService() {
    private val sender = Executors.newSingleThreadExecutor()

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        val settings = Settings(this)
        if (!settings.upiListener || !settings.hasServer) return
        if (sbn.packageName !in settings.upiPackageList) return
        val n = sbn.notification ?: return
        if (n.flags and Notification.FLAG_GROUP_SUMMARY != 0) return // "3 new payments" summaries

        val extras = n.extras
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()
        val big = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()
        val sub = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString().orEmpty()
        if (title.isBlank() && text.isBlank() && big.isBlank()) return

        val pkg = sbn.packageName
        val key = sbn.key
        val postTime = sbn.postTime
        sender.execute {
            val server = ServerClient(settings)
            for (attempt in 1..6) {
                try {
                    val result = server.forwardUpi(pkg, title, text, big, sub, key, postTime)
                    BridgeStatus.log("UPI: ${listOf(title, text).filter { it.isNotBlank() }.joinToString(" · ").take(60)} → $result")
                    return@execute
                } catch (e: Exception) {
                    BridgeStatus.log("UPI: could not reach server (try $attempt): ${e.message}")
                    try { Thread.sleep(5_000L * attempt) } catch (_: InterruptedException) { return@execute }
                }
            }
        }
    }

    override fun onDestroy() {
        sender.shutdown()
        super.onDestroy()
    }

    companion object {
        /** True when the owner has allowed notification access in Android settings. */
        fun hasAccess(context: Context): Boolean =
            NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)

        fun component(context: Context) = ComponentName(context, UpiListenerService::class.java)
    }
}
