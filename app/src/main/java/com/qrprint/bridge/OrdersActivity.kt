package com.qrprint.bridge

import android.app.Activity
import android.app.AlertDialog
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/**
 * All prints: every order for this printer, newest first, refreshed every few seconds.
 * Orders waiting for payment are at the top with "Payment received" / "Not received".
 */
class OrdersActivity : Activity() {
    private lateinit var settings: Settings
    private lateinit var list: LinearLayout
    private lateinit var summary: TextView
    private val ui = Handler(Looper.getMainLooper())
    private var visible = false
    private var manualConfirm = true
    private val tick = object : Runnable {
        override fun run() { if (visible) { load(); ui.postDelayed(this, 5_000) } }
    }
    private val time = SimpleDateFormat("d MMM, h:mm a", Locale("en", "IN"))
    private val dp get() = resources.displayMetrics.density

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = Settings(this)
        title = "All prints"
        val pad = (16 * dp).toInt()
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }
        summary = TextView(this).apply { textSize = 15f; setTextColor(Color.BLACK) }.also { col.addView(it) }
        Button(this).apply { text = "Refresh"; setOnClickListener { load() } }.also { col.addView(it) }
        list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }.also { col.addView(it) }
        setContentView(ScrollView(this).apply { addView(col) })
    }

    override fun onResume() { super.onResume(); visible = true; ui.post(tick) }
    override fun onPause() { visible = false; ui.removeCallbacks(tick); super.onPause() }

    private fun load() {
        if (!settings.hasServer) { summary.text = "Set up the server first (Scan setup QR)."; return }
        Thread {
            try {
                val (orders, manual) = ServerClient(settings).orders(100)
                ui.post { if (!isFinishing) { manualConfirm = manual; render(orders) } }
            } catch (e: Exception) {
                ui.post { if (!isFinishing) summary.text = "Server not reachable: ${e.message}" }
            }
        }.start()
    }

    private fun render(orders: List<OrderRow>) {
        val dayStart = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
        }.timeInMillis
        val today = orders.filter { it.createdAt >= dayStart && it.state == "done" }
        val paidToday = today.filter { it.payMethod !in setOf("test", "fake", "free") }
        val waiting = orders.filter { it.waitingForPayment }
        summary.text = buildString {
            append("Today: ${today.size} printed · ₹${"%.2f".format(paidToday.sumOf { it.amount } / 100.0)}")
            append(" · ${today.sumOf { it.sheets * it.copies }} sheets")
            if (waiting.isNotEmpty()) append("\n${waiting.size} customer${if (waiting.size > 1) "s" else ""} ${if (manualConfirm) "waiting for you to confirm payment" else "paying (checked automatically)"}")
            if (!manualConfirm) append("\nConfirm buttons are off (admin → Payment check: Automatic only)")
        }
        list.removeAllViews()
        if (orders.isEmpty()) {
            list.addView(TextView(this).apply { text = "No orders yet."; setPadding(0, (16 * dp).toInt(), 0, 0) })
            return
        }
        (waiting + orders.filterNot { it.waitingForPayment }).forEach { list.addView(row(it)) }
    }

    private fun row(o: OrderRow): View {
        val pad = (12 * dp).toInt()
        val (label, color) = STATES[o.state] ?: (o.state to "#64748b")
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
            background = GradientDrawable().apply {
                cornerRadius = 12 * dp
                setColor(if (o.waitingForPayment) Color.parseColor("#fef3c7") else Color.parseColor("#f1f5f9"))
            }
            layoutParams = LinearLayout.LayoutParams(-1, -2).apply { topMargin = (10 * dp).toInt() }
        }
        val top = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        top.addView(TextView(this).apply {
            text = if (o.payMethod == "free") "Free" else "₹${o.amountText}"
            textSize = 20f; setTypeface(null, Typeface.BOLD); setTextColor(Color.BLACK)
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
        })
        top.addView(TextView(this).apply {
            text = label; textSize = 13f; setTypeface(null, Typeface.BOLD); setTextColor(Color.WHITE)
            setPadding(pad, pad / 3, pad, pad / 3)
            background = GradientDrawable().apply { cornerRadius = 20 * dp; setColor(Color.parseColor(color)) }
        })
        box.addView(top)
        box.addView(TextView(this).apply {
            textSize = 13.5f; setTextColor(Color.parseColor("#334155"))
            text = buildString {
                append("${time.format(Date(o.createdAt))} · ${o.ref.ifEmpty { o.id }}")
                if (o.payMethod in setOf("test", "fake")) append(" · TEST")
                append("\n${o.summary}")
                if (o.fileNames.isNotBlank()) append("\n${o.fileNames.take(80)}")
                if (o.message.isNotBlank()) append("\n${o.message}")
            }
        })
        if (manualConfirm && (o.waitingForPayment || (o.payMethod == "upi" && o.state == "rejected"))) {
            val buttons = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            buttons.addView(Button(this).apply {
                text = "Payment received"
                layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
                setOnClickListener { ask(o, true) }
            })
            if (o.waitingForPayment) buttons.addView(Button(this).apply {
                text = "Not received"
                layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
                setOnClickListener { ask(o, false) }
            })
            box.addView(buttons)
        }
        return box
    }

    private fun ask(o: OrderRow, received: Boolean) {
        AlertDialog.Builder(this)
            .setTitle(if (received) "Payment received?" else "Not received?")
            .setMessage(if (received) "Did ₹${o.amountText} (${o.ref}) arrive in your UPI app? The order prints right away."
                else "Tell the customer the shop did not get ₹${o.amountText}? You can still confirm it within an hour if it arrives late.")
            .setPositiveButton(if (received) "Yes, print" else "Not received") { _, _ ->
                Thread {
                    val msg = try { ServerClient(settings).answerPayment(o.id, received) } catch (e: Exception) { "Could not reach the server: ${e.message}" }
                    ui.post {
                        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                        PaymentAlerts.cancel(this, o.id)
                        BridgeStatus.log("₹${o.amountText} ${o.ref}: $msg")
                        load()
                    }
                }.start()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    companion object {
        private val STATES = mapOf(
            "awaiting_payment" to ("Waiting for payment" to "#d97706"),
            "paid" to ("Paid · sending" to "#2563eb"),
            "sent" to ("Printing" to "#2563eb"),
            "printing" to ("Printing" to "#2563eb"),
            "done" to ("Printed" to "#15803d"),
            "failed" to ("Failed" to "#b91c1c"),
            "refunded" to ("Refunded" to "#b91c1c"),
            "refund_owed" to ("Refund owed" to "#b91c1c"),
            "refund_failed" to ("Refund failed" to "#b91c1c"),
            "stuck" to ("Check printer" to "#b91c1c"),
            "rejected" to ("Not received" to "#64748b"),
            "expired" to ("Not paid" to "#94a3b8"),
        )
    }
}
