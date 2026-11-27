package com.qrprint.bridge

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat

/**
 * Answering "a customer is paying": Payment received → the order prints at once;
 * Not received → the customer is told the shop didn't get the money.
 * The same [send] is used by the notification buttons, the floating pop-up, the full-screen
 * alert and the All prints screen. (The ringing itself is in [OrderAlerts].)
 */
object PaymentAlerts {
    private const val RESULT_CHANNEL = "payment-results"
    const val ACTION = "com.qrprint.bridge.PAYMENT_ANSWER"
    private val main = Handler(Looper.getMainLooper())

    fun idFor(orderId: String) = 1000 + (orderId.hashCode() and 0x0fffffff)

    fun answerIntent(ctx: Context, t: Track, received: Boolean): PendingIntent {
        val i = Intent(ctx, PaymentActionReceiver::class.java).setAction(ACTION)
            .putExtra("id", t.id).putExtra("received", received).putExtra("label", "${t.amountLabel} ${t.shortRef}")
        return PendingIntent.getBroadcast(
            ctx, idFor(t.id) * 2 + if (received) 1 else 0, i,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    fun cancel(ctx: Context, orderId: String) = OrderAlerts.stopRing(ctx, orderId)

    /**
     * Sends the answer to the server in the background. The bell stops at once; [done] gets the
     * server's message on the main thread (or a "not sent" message if the server can't be reached).
     */
    fun send(ctx: Context, id: String, received: Boolean, label: String, done: ((String, Boolean) -> Unit)? = null) {
        val app = ctx.applicationContext
        OrderAlerts.stopRing(app, id)
        if (id.startsWith(Live.DEMO)) {
            Live.runDemo(id, received)
            val msg = if (received) "Demo: payment confirmed — watch it print" else "Demo: marked as not received"
            main.post { done?.invoke(msg, true) }
            return
        }
        Thread {
            val (msg, ok) = try {
                ServerClient(Settings(app)).answerPayment(id, received) to true
            } catch (e: Exception) {
                "not sent — no internet? Try again from All prints (${e.message})" to false
            }
            BridgeStatus.log("$label: $msg")
            if (ok) {
                if (received) Live.stage(id, Stage.QUEUED) else Live.paymentGone(id)
            }
            main.post {
                if (!ok) Live.ringAgain(id) // still unanswered
                done?.invoke(msg, ok)
            }
        }.start()
    }

    /** A short, quiet note with the result of a button press. */
    fun result(ctx: Context, orderId: String, text: String) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(android.app.NotificationChannel(RESULT_CHANNEL, "Payment results", NotificationManager.IMPORTANCE_LOW))
        }
        val n = NotificationCompat.Builder(ctx, RESULT_CHANNEL)
            .setSmallIcon(R.drawable.ic_print)
            .setContentTitle(text)
            .setAutoCancel(true)
            .setTimeoutAfter(60_000)
            .build()
        nm.notify(idFor(orderId) + 0x40000000, n)
    }
}

/** Handles the notification buttons without opening the app. */
class PaymentActionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != PaymentAlerts.ACTION) return
        val id = intent.getStringExtra("id") ?: return
        val received = intent.getBooleanExtra("received", false)
        val label = intent.getStringExtra("label") ?: id
        val app = ctx.applicationContext
        val pending = goAsync() // keeps the app alive until the server has answered
        PaymentAlerts.send(app, id, received, label) { msg, _ ->
            PaymentAlerts.result(app, id, "$label: $msg")
            pending.finish()
        }
    }
}
