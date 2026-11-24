package com.qrprint.bridge

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat

/**
 * "A customer is paying" alerts. When a customer taps Pay and sees the UPI QR, the bridge
 * phone rings with the amount and two buttons:
 *   Payment received → the order prints at once
 *   Not received     → the customer is told the shop didn't get the money
 * (If the automatic payment listener matches the payment first, the alert just disappears.)
 */
object PaymentAlerts {
    private const val CHANNEL = "payments"
    private const val RESULT_CHANNEL = "payment-results"
    const val ACTION = "com.qrprint.bridge.PAYMENT_ANSWER"

    fun createChannels(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Customer payments", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Rings when a customer is paying, so you can confirm the money arrived"
            enableVibration(true)
        })
        nm.createNotificationChannel(NotificationChannel(RESULT_CHANNEL, "Payment results", NotificationManager.IMPORTANCE_LOW))
    }

    fun idFor(orderId: String) = 1000 + (orderId.hashCode() and 0x0fffffff)

    fun show(ctx: Context, o: OrderRow) {
        createChannels(ctx)
        val open = PendingIntent.getActivity(
            ctx, idFor(o.id), Intent(ctx, OrdersActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_print)
            .setContentTitle("₹${o.amountText} to receive · ${o.ref.ifEmpty { o.id }}")
            .setContentText("${o.summary}. Check your UPI app, then tap Payment received.")
            .setStyle(NotificationCompat.BigTextStyle().bigText(
                "A customer is paying ₹${o.amountText} (reference ${o.ref.ifEmpty { "–" }}).\n${o.summary}\n" +
                    "Check that ₹${o.amountText} arrived in your UPI app, then tap Payment received to print."))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setOnlyAlertOnce(true)
            .setAutoCancel(false)
            .setContentIntent(open)
            .addAction(0, "Payment received", answer(ctx, o, true))
            .addAction(0, "Not received", answer(ctx, o, false))
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify(idFor(o.id), n)
    }

    fun cancel(ctx: Context, orderId: String) =
        ctx.getSystemService(NotificationManager::class.java).cancel(idFor(orderId))

    private fun answer(ctx: Context, o: OrderRow, received: Boolean): PendingIntent {
        val i = Intent(ctx, PaymentActionReceiver::class.java).setAction(ACTION)
            .putExtra("id", o.id).putExtra("received", received).putExtra("label", "₹${o.amountText} ${o.ref}")
        return PendingIntent.getBroadcast(
            ctx, idFor(o.id) * 2 + if (received) 1 else 0, i,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** A short, quiet note with the result of a button press. */
    fun result(ctx: Context, orderId: String, text: String) {
        createChannels(ctx)
        val n = NotificationCompat.Builder(ctx, RESULT_CHANNEL)
            .setSmallIcon(R.drawable.ic_print)
            .setContentTitle(text)
            .setAutoCancel(true)
            .setTimeoutAfter(60_000)
            .build()
        // Own id, so clearing the payment alert doesn't also clear this note.
        ctx.getSystemService(NotificationManager::class.java).cancel(idFor(orderId))
        ctx.getSystemService(NotificationManager::class.java).notify(idFor(orderId) + 0x40000000, n)
    }
}

/** Handles the notification buttons without opening the app. */
class PaymentActionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != PaymentAlerts.ACTION) return
        val id = intent.getStringExtra("id") ?: return
        val received = intent.getBooleanExtra("received", false)
        val label = intent.getStringExtra("label") ?: id
        val pending = goAsync()
        val app = ctx.applicationContext
        Thread {
            try {
                val msg = ServerClient(Settings(app)).answerPayment(id, received)
                BridgeStatus.log("$label: $msg")
                PaymentAlerts.result(app, id, "$label: $msg")
            } catch (e: Exception) {
                BridgeStatus.log("$label: could not reach the server (${e.message})")
                PaymentAlerts.result(app, id, "$label: not sent — open All prints and try again")
            } finally {
                pending.finish()
            }
        }.start()
    }
}
