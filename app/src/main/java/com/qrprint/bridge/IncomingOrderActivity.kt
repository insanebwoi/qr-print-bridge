package com.qrprint.bridge

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/**
 * The "incoming order" screen, like a delivery-partner app's new-order request. Opens over the
 * lock screen when a customer is paying: amount, what they're printing, a countdown, a button to
 * check the UPI app, and big Not received / Received buttons. Closes itself when the order is answered.
 */
class IncomingOrderActivity : Activity() {
    private val ui = Handler(Looper.getMainLooper())
    private lateinit var amount: TextView
    private lateinit var details: TextView
    private lateinit var countdown: TextView
    private lateinit var status: TextView
    private lateinit var yes: Button
    private lateinit var no: Button
    private var orderId: String? = null
    private var busy = false

    private val listener: (LiveEvent, Track?) -> Unit = { _, t -> if (t == null || t.id == orderId) render() }
    private val tick = object : Runnable { override fun run() { renderCountdown(); ui.postDelayed(this, 1000) } }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        else @Suppress("DEPRECATION") window.addFlags(
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.statusBarColor = DARK
        setContentView(build())
        pick(intent)
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); pick(intent) }

    private fun pick(i: Intent?) {
        orderId = i?.getStringExtra("id")?.takeIf { Live.get(it)?.stage == Stage.PAYING } ?: Live.paying().firstOrNull()?.id
        busy = false
        render()
    }

    override fun onStart() { super.onStart(); Live.listen(listener); ui.post(tick) }
    override fun onStop() { Live.unlisten(listener); ui.removeCallbacks(tick); super.onStop() }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun round(color: Int, radius: Int, stroke: Int = 0) = GradientDrawable().apply {
        setColor(color); cornerRadius = dp(radius).toFloat(); if (stroke != 0) setStroke(dp(2), stroke)
    }

    private fun build(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(0xFF1E293B.toInt(), DARK))
            setPadding(dp(24), dp(40), dp(24), dp(28))
        }
        fun text(size: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
            textSize = size; setTextColor(color); gravity = Gravity.CENTER
            if (bold) typeface = Typeface.DEFAULT_BOLD
        }.also { root.addView(it, LinearLayout.LayoutParams(-1, -2)) }

        text(13f, 0xFFF59E0B.toInt(), true).apply { text = "● NEW ORDER"; letterSpacing = 0.15f }
        root.addView(View(this), LinearLayout.LayoutParams(1, dp(18)))
        amount = text(56f, Color.WHITE, true)
        details = text(17f, 0xFFCBD5E1.toInt()).apply { setPadding(0, dp(8), 0, 0); setLineSpacing(0f, 1.25f) }
        root.addView(View(this), LinearLayout.LayoutParams(1, 0, 1f))
        countdown = text(15f, 0xFFF8FAFC.toInt(), true).apply {
            background = round(0x33F59E0B, 20); setPadding(dp(16), dp(8), dp(16), dp(8))
        }.also { (it.layoutParams as LinearLayout.LayoutParams).apply { width = -2; gravity = Gravity.CENTER_HORIZONTAL } }
        root.addView(View(this), LinearLayout.LayoutParams(1, dp(18)))
        Button(this).apply {
            text = "Check my UPI app"; setTextColor(Color.WHITE); isAllCaps = false; textSize = 15f
            background = round(Color.TRANSPARENT, 26, 0x66FFFFFF)
            setOnClickListener { openUpiApp() }
        }.also { root.addView(it, LinearLayout.LayoutParams(-1, dp(52))) }
        root.addView(View(this), LinearLayout.LayoutParams(1, dp(14)))
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        no = Button(this).apply {
            text = "✗  Not received"; setTextColor(Color.WHITE); isAllCaps = false; textSize = 17f
            background = round(0xFFDC2626.toInt(), 30)
            setOnClickListener { answer(false) }
        }
        yes = Button(this).apply {
            text = "✓  Received"; setTextColor(Color.WHITE); isAllCaps = false; textSize = 17f; typeface = Typeface.DEFAULT_BOLD
            background = round(0xFF16A34A.toInt(), 30)
            setOnClickListener { answer(true) }
        }
        row.addView(no, LinearLayout.LayoutParams(0, dp(64), 1f).apply { marginEnd = dp(8) })
        row.addView(yes, LinearLayout.LayoutParams(0, dp(64), 1.3f).apply { marginStart = dp(8) })
        root.addView(row, LinearLayout.LayoutParams(-1, -2))
        status = text(14f, 0xFF94A3B8.toInt()).apply { setPadding(0, dp(14), 0, 0) }
        return root
    }

    private fun render() {
        val t = orderId?.let { Live.get(it) }
        if (t == null || t.stage != Stage.PAYING) {
            if (!busy) { finishSoon(if (t == null) "Order closed" else "✓ ${t.stage.label}") }
            return
        }
        amount.text = t.amountLabel
        details.text = "${t.summary}\nReference ${t.shortRef}${if (t.demo) "  ·  demo" else ""}"
        val more = Live.paying().size - 1
        status.text = if (more > 0) "+$more more customer${if (more > 1) "s" else ""} paying" else "Check the money arrived, then tap Received"
        yes.isEnabled = !busy; no.isEnabled = !busy
        renderCountdown()
    }

    private fun renderCountdown() {
        val t = orderId?.let { Live.get(it) } ?: return
        val left = (t.payExpires - System.currentTimeMillis()) / 1000
        countdown.text = if (t.payExpires <= 0) "Waiting for you" else if (left > 0) "Customer waiting · %d:%02d".format(left / 60, left % 60) else "Payment time over"
    }

    private fun answer(received: Boolean) {
        val t = orderId?.let { Live.get(it) } ?: return finish()
        busy = true; yes.isEnabled = false; no.isEnabled = false
        status.text = "Sending…"
        PaymentAlerts.send(this, t.id, received, "${t.amountLabel} ${t.shortRef}") { msg, ok ->
            busy = false
            if (!ok) { status.text = msg; yes.isEnabled = true; no.isEnabled = true; return@send }
            // Next customer waiting? Show them; otherwise close.
            val next = Live.paying().firstOrNull { it.id != t.id }
            if (next != null) { orderId = next.id; render() } else finishSoon(if (received) "✓ Printing now" else msg)
        }
    }

    private fun finishSoon(msg: String) {
        status.text = msg
        yes.isEnabled = false; no.isEnabled = false
        ui.postDelayed({ if (!isFinishing) finish() }, 1200)
    }

    private fun openUpiApp() {
        // Unlock first if needed, then open the first UPI app that is installed.
        val km = getSystemService(KeyguardManager::class.java)
        val launch = Settings(this).upiPackageList.firstNotNullOfOrNull { packageManager.getLaunchIntentForPackage(it) }
        if (launch == null) { status.text = "No UPI app found on this phone"; return }
        if (Build.VERSION.SDK_INT >= 26 && km.isKeyguardLocked) {
            km.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
                override fun onDismissSucceeded() { startActivity(launch) }
            })
        } else startActivity(launch)
    }

    companion object { private const val DARK = 0xFF0F172A.toInt() }
}
