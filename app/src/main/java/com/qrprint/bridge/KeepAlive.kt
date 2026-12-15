package com.qrprint.bridge

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock

/**
 * A safety net: every ~15 minutes Android wakes this, and if the bridge should be running it is
 * started again (if it is already running, its watchdog just checks its workers). Covers phones
 * whose battery saver stops apps in the background.
 */
class KeepAlive : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val s = Settings(context)
        if (!s.running || !s.hasServer || !s.hasPrinter) return
        // Allowed from the background because the app is exempt from battery optimisation;
        // if a phone still refuses, the next alarm tries again.
        runCatching { BridgeService.start(context) }
            .onFailure { BridgeStatus.log("Keep-alive could not restart the bridge: ${it.message}") }
    }

    companion object {
        private const val EVERY = 15 * 60_000L

        private fun intent(ctx: Context) = PendingIntent.getBroadcast(
            ctx, 7, Intent(ctx, KeepAlive::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        fun schedule(ctx: Context) {
            val am = ctx.getSystemService(AlarmManager::class.java) ?: return
            runCatching {
                am.setInexactRepeating(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    SystemClock.elapsedRealtime() + EVERY, EVERY, intent(ctx))
            }
        }

        fun cancel(ctx: Context) {
            ctx.getSystemService(AlarmManager::class.java)?.cancel(intent(ctx))
        }
    }
}
