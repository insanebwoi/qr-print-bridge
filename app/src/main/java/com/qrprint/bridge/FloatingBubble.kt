package com.qrprint.bridge

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings as AndroidSettings
import android.text.TextUtils
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import kotlin.math.hypot
import kotlin.math.min

/**
 * A floating bubble that stays on top of every app (like chat heads), and a pop-up card that
 * slides down from the top when something happens:
 *   - a customer is paying → amount, countdown, "Check UPI app", Not received / ✓ Received
 *     (it stays on top of Google Pay / PhonePe, so you can check the money and answer right there)
 *   - an order is printing → live stages and a progress bar
 *   - printed → "✓ Printed · ₹12 earned", then it tucks itself away
 * The bubble's ring shows the state: green ready, blue printing (with progress), pulsing orange when
 * a customer is paying, red when the printer needs attention. Tap it for today's summary; drag it to
 * the ✕ at the bottom to hide it until the next order. Needs "Display over other apps".
 */
@SuppressLint("StaticFieldLeak") // holds the application context only
object FloatingBubble {
    private val ui = Handler(Looper.getMainLooper())
    private var app: Context? = null
    private var wm: WindowManager? = null
    private var bubble: BubbleView? = null
    private var bubbleLp: WindowManager.LayoutParams? = null
    private var cardHost: FrameLayout? = null
    private var cardLp: WindowManager.LayoutParams? = null
    private var trash: TextView? = null
    private var hidden = false              // dragged to ✕: stays away until the next new order
    private var mode: Mode? = null           // what the card is showing, or null when closed
    private var minimized = mutableSetOf<String>() // orders whose card the owner closed
    private val announced = mutableSetOf<String>()
    private var busy = false

    private sealed class Mode {
        data class Pay(val id: String) : Mode()
        data class Order(val id: String) : Mode()
        object Panel : Mode()
    }

    fun allowed(ctx: Context) = Build.VERSION.SDK_INT < 23 || AndroidSettings.canDrawOverlays(ctx)

    /** Shows the bubble if the owner turned it on and allowed it; removes it otherwise. */
    fun refresh(ctx: Context) {
        if (Settings(ctx).floatingPopup && allowed(ctx)) attach(ctx) else detach()
    }

    fun attach(ctx: Context) {
        if (bubble != null || !allowed(ctx)) return
        val c = ctx.applicationContext
        app = c
        wm = c.getSystemService(WindowManager::class.java)
        val s = Settings(c)
        val size = dp(72)
        val lp = WindowManager.LayoutParams(size, size, overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            x = if (s.bubbleX >= 0) s.bubbleX else screenW() - size
            y = if (s.bubbleY >= 0) s.bubbleY else screenH() / 3
        }
        val v = BubbleView(c)
        v.setOnTouchListener(Drag())
        runCatching { wm!!.addView(v, lp) }.onFailure { app = null; return }
        bubble = v; bubbleLp = lp
        hidden = false
        Live.listen(listener)
        redrawBubble()
        // Anyone already paying gets the card straight away.
        Live.paying().firstOrNull()?.let { show(Mode.Pay(it.id)) }
    }

    fun detach() {
        Live.unlisten(listener)
        closeCard(animate = false)
        bubble?.let { b -> b.stop(); runCatching { wm?.removeView(b) } }
        trash?.let { runCatching { wm?.removeView(it) } }
        bubble = null; bubbleLp = null; trash = null
    }

    private val listener: (LiveEvent, Track?) -> Unit = { e, t -> onEvent(e, t) }

    private fun onEvent(e: LiveEvent, t: Track?) {
        if (bubble == null) return
        when (e) {
            LiveEvent.NEW_PAYMENT -> if (t != null) { unhide(); minimized -= t.id; show(Mode.Pay(t.id)) }
            LiveEvent.UPDATE -> if (t != null && t.stage != Stage.PAYING) {
                val m = mode
                val mine = (m is Mode.Pay && m.id == t.id) || (m is Mode.Order && m.id == t.id)
                if (mine || (m == null && t.id !in announced && t.id !in minimized)) { unhide(); show(Mode.Order(t.id)) }
                else if (m is Mode.Panel) renderCard()
            } else if (t != null && (mode as? Mode.Pay)?.id == t.id) renderCard()
            LiveEvent.DONE, LiveEvent.FAILED -> if (t != null) {
                val m = mode
                if (m == null || (m is Mode.Order && m.id == t.id) || (m is Mode.Pay && m.id == t.id)) {
                    if (t.id !in minimized) { unhide(); show(Mode.Order(t.id)) }
                    ui.postDelayed({ if ((mode as? Mode.Order)?.id == t.id) nextOrClose() }, if (e == LiveEvent.DONE) 4_500 else 8_000)
                } else if (m is Mode.Panel) renderCard()
            }
            LiveEvent.GONE -> if (t != null) {
                val m = mode
                if ((m is Mode.Pay && m.id == t.id) || (m is Mode.Order && m.id == t.id)) nextOrClose()
                announced -= t.id; minimized -= t.id
            }
            LiveEvent.PRINTER, LiveEvent.TODAY -> if (mode is Mode.Panel) renderCard()
        }
        redrawBubble()
    }

    private fun nextOrClose() {
        val next = Live.paying().firstOrNull { it.id !in minimized }
        if (next != null) show(Mode.Pay(next.id)) else closeCard()
    }

    private fun unhide() {
        if (!hidden) return
        hidden = false
        bubble?.visibility = View.VISIBLE
    }

    // ── The bubble ──
    private fun redrawBubble() {
        val b = bubble ?: return
        val paying = Live.paying()
        val order = Live.printing()
        b.state = when {
            paying.isNotEmpty() -> BubbleView.PAYING
            order?.stage == Stage.STOPPED || !Live.printerOk -> BubbleView.PROBLEM
            order != null -> BubbleView.PRINTING
            else -> BubbleView.READY
        }
        b.progress = order?.percent ?: 0
        b.badge = paying.size
        b.invalidate()
        if (b.state == BubbleView.PAYING) b.pulse() else b.stop()
    }

    private class Drag : View.OnTouchListener {
        private var downX = 0f; private var downY = 0f; private var startX = 0; private var startY = 0
        private var dragging = false
        private val slop = ViewConfiguration.get(app!!).scaledTouchSlop

        override fun onTouch(v: View, e: MotionEvent): Boolean {
            val lp = bubbleLp ?: return false
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downX = e.rawX; downY = e.rawY; startX = lp.x; startY = lp.y; dragging = false }
                MotionEvent.ACTION_MOVE -> {
                    val dx = e.rawX - downX; val dy = e.rawY - downY
                    if (!dragging && hypot(dx, dy) > slop) { dragging = true; showTrash(true) }
                    if (dragging) {
                        lp.x = startX + dx.toInt(); lp.y = (startY + dy.toInt()).coerceIn(0, screenH() - lp.height)
                        runCatching { wm?.updateViewLayout(v, lp) }
                        trash?.isSelected = overTrash(e.rawX, e.rawY)
                        trash?.alpha = if (overTrash(e.rawX, e.rawY)) 1f else 0.75f
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (!dragging) { if (e.actionMasked == MotionEvent.ACTION_UP) tap() ; return true }
                    val drop = overTrash(e.rawX, e.rawY)
                    showTrash(false)
                    if (drop) hideBubble() else snap(v, lp)
                }
            }
            return true
        }
    }

    private fun tap() {
        when {
            mode != null -> closeCard(userClosed = true)
            Live.paying().isNotEmpty() -> show(Mode.Pay(Live.paying().first().id))
            Live.printing() != null -> show(Mode.Order(Live.printing()!!.id))
            else -> show(Mode.Panel)
        }
    }

    private fun snap(v: View, lp: WindowManager.LayoutParams) {
        val target = if (lp.x + lp.width / 2 < screenW() / 2) 0 else screenW() - lp.width
        ValueAnimator.ofInt(lp.x, target).apply {
            duration = 260; interpolator = OvershootInterpolator(1.1f)
            addUpdateListener { lp.x = it.animatedValue as Int; runCatching { wm?.updateViewLayout(v, lp) } }
        }.start()
        app?.let { Settings(it).apply { bubbleX = target; bubbleY = lp.y } }
    }

    private fun hideBubble() {
        hidden = true
        bubble?.visibility = View.GONE
        closeCard()
        app?.let { android.widget.Toast.makeText(it, "Bubble hidden until the next order", android.widget.Toast.LENGTH_SHORT).show() }
    }

    private fun showTrash(on: Boolean) {
        val c = app ?: return
        if (on && trash == null) {
            val t = TextView(c).apply {
                text = "✕"; textSize = 22f; setTextColor(Color.WHITE); gravity = Gravity.CENTER
                background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(0xCC0F172A.toInt()); setStroke(dp(2), 0x99FFFFFF.toInt()) }
                alpha = 0f
            }
            val lp = WindowManager.LayoutParams(dp(64), dp(64), overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE, PixelFormat.TRANSLUCENT).apply {
                gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL; y = dp(56)
            }
            runCatching { wm?.addView(t, lp); trash = t; t.animate().alpha(0.75f).setDuration(150).start() }
        } else if (!on) {
            trash?.let { runCatching { wm?.removeView(it) } }
            trash = null
        }
    }

    private fun overTrash(x: Float, y: Float) = hypot(x - screenW() / 2f, y - (screenH() - dp(88))) < dp(80)

    // ── The pop-up card ──
    private fun show(m: Mode) {
        val c = app ?: return
        if (m is Mode.Order) announced += m.id
        val wasOpen = cardHost != null
        mode = m
        busy = false
        if (!wasOpen) {
            val host = FrameLayout(c).apply { setPadding(dp(10), dp(6), dp(10), dp(12)); clipToPadding = false }
            val lp = WindowManager.LayoutParams(min(screenW(), dp(480)), WindowManager.LayoutParams.WRAP_CONTENT, overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                PixelFormat.TRANSLUCENT).apply {
                gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL; y = statusBar()
            }
            runCatching { wm?.addView(host, lp) }.onFailure { mode = null; return }
            cardHost = host; cardLp = lp
        }
        renderCard()
        if (!wasOpen) cardHost?.getChildAt(0)?.apply {
            translationY = -dp(220).toFloat(); alpha = 0f
            animate().translationY(0f).alpha(1f).setDuration(320).setInterpolator(DecelerateInterpolator()).start()
        }
        ui.removeCallbacks(tick); ui.post(tick)
    }

    private fun closeCard(animate: Boolean = true, userClosed: Boolean = false) {
        val host = cardHost ?: run { mode = null; return }
        if (userClosed) when (val m = mode) { is Mode.Pay -> minimized += m.id; is Mode.Order -> minimized += m.id; else -> Unit }
        mode = null
        cardHost = null
        ui.removeCallbacks(tick)
        val card = host.getChildAt(0)
        if (animate && card != null) {
            card.animate().translationY(-card.height.toFloat() - dp(20)).alpha(0f).setDuration(220)
                .withEndAction { runCatching { wm?.removeView(host) } }.start()
        } else runCatching { wm?.removeView(host) }
    }

    private val tick = object : Runnable {
        override fun run() {
            val m = mode as? Mode.Pay ?: return
            countdownView?.text = countdownText(Live.get(m.id))
            ui.postDelayed(this, 1000)
        }
    }
    private var countdownView: TextView? = null

    private fun countdownText(t: Track?): String {
        if (t == null || t.payExpires <= 0) return "Customer waiting"
        val left = (t.payExpires - System.currentTimeMillis()) / 1000
        return if (left > 0) "⏱ %d:%02d left".format(left / 60, left % 60) else "⏱ payment time over"
    }

    private fun renderCard() {
        val c = app ?: return
        val host = cardHost ?: return
        val card = LinearLayout(c).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(20).toFloat() }
            elevation = dp(10).toFloat()
            setPadding(dp(16), dp(14), dp(16), dp(14))
        }
        countdownView = null
        when (val m = mode) {
            is Mode.Pay -> payCard(c, card, Live.get(m.id) ?: return nextOrClose())
            is Mode.Order -> orderCard(c, card, Live.get(m.id) ?: return closeCard())
            Mode.Panel -> panelCard(c, card)
            null -> return
        }
        val old = host.getChildAt(0)
        host.removeAllViews()
        host.addView(card, FrameLayout.LayoutParams(-1, -2))
        if (old != null) { card.translationY = 0f; card.alpha = 1f }
    }

    private fun header(c: Context, card: LinearLayout, dot: Int, title: String, sub: String) {
        val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        row.addView(View(c).apply { background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(dot) } },
            LinearLayout.LayoutParams(dp(10), dp(10)).apply { marginEnd = dp(10) })
        val texts = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL }
        texts.addView(TextView(c).apply { text = title; textSize = 17f; setTextColor(INK); typeface = Typeface.DEFAULT_BOLD; maxLines = 1; ellipsize = TextUtils.TruncateAt.END })
        if (sub.isNotEmpty()) texts.addView(TextView(c).apply { text = sub; textSize = 13.5f; setTextColor(MUTED); maxLines = 2; ellipsize = TextUtils.TruncateAt.END })
        row.addView(texts, LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(TextView(c).apply {
            text = "–"; textSize = 22f; setTextColor(MUTED); gravity = Gravity.CENTER
            contentDescription = "Minimise"
            setOnClickListener { closeCard(userClosed = true) }
        }, LinearLayout.LayoutParams(dp(40), dp(40)))
        card.addView(row)
    }

    private fun pill(c: Context, text: String, bg: Int, fg: Int, bold: Boolean = true, onClick: () -> Unit) = Button(c).apply {
        this.text = text; isAllCaps = false; textSize = 15f; setTextColor(fg); stateListAnimator = null
        if (bold) typeface = Typeface.DEFAULT_BOLD
        minHeight = 0; minimumHeight = 0; setPadding(dp(8), 0, dp(8), 0)
        background = GradientDrawable().apply { setColor(bg); cornerRadius = dp(24).toFloat() }
        setOnClickListener { onClick() }
    }

    private fun payCard(c: Context, card: LinearLayout, t: Track) {
        val more = Live.paying().size - 1
        header(c, card, ORANGE, "${t.amountLabel} incoming${if (t.demo) " · demo" else ""}",
            "${t.summary} · Ref ${t.shortRef}${if (more > 0) " · +$more more" else ""}")
        val line = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(10), 0, dp(12)) }
        countdownView = TextView(c).apply {
            text = countdownText(t); textSize = 13.5f; setTextColor(0xFFB45309.toInt()); typeface = Typeface.DEFAULT_BOLD
            background = GradientDrawable().apply { setColor(0xFFFEF3C7.toInt()); cornerRadius = dp(12).toFloat() }
            setPadding(dp(10), dp(4), dp(10), dp(4))
        }
        line.addView(countdownView)
        line.addView(View(c), LinearLayout.LayoutParams(0, 1, 1f))
        line.addView(TextView(c).apply {
            text = "Check UPI app ›"; textSize = 14f; setTextColor(BLUE); typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(8), dp(6), 0, dp(6))
            setOnClickListener { openUpi(c) }
        })
        card.addView(line)
        val status = TextView(c).apply { textSize = 13f; setTextColor(MUTED); visibility = View.GONE; setPadding(0, 0, 0, dp(8)) }
        card.addView(status)
        val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL }
        val no = pill(c, "✗ Not received", 0xFFFEE2E2.toInt(), RED) {}
        val yes = pill(c, "✓ Received", GREEN, Color.WHITE) {}
        fun answer(received: Boolean) {
            if (busy) return
            busy = true; yes.isEnabled = false; no.isEnabled = false
            status.visibility = View.VISIBLE; status.text = "Sending…"
            PaymentAlerts.send(c, t.id, received, "${t.amountLabel} ${t.shortRef}") { msg, ok ->
                busy = false
                if (!ok) { status.text = msg; yes.isEnabled = true; no.isEnabled = true }
                // On success Live moves the order on: the card turns into the order tracker, or closes.
            }
        }
        no.setOnClickListener { answer(false) }
        yes.setOnClickListener { answer(true) }
        row.addView(no, LinearLayout.LayoutParams(0, dp(48), 1f).apply { marginEnd = dp(6) })
        row.addView(yes, LinearLayout.LayoutParams(0, dp(48), 1.25f).apply { marginStart = dp(6) })
        card.addView(row)
    }

    private fun orderCard(c: Context, card: LinearLayout, t: Track) {
        val (dot, title) = when (t.stage) {
            Stage.DONE -> GREEN to "✓ Printed · ${if (t.amountLabel == "Free") "free print" else "${t.amountLabel} earned"}"
            Stage.FAILED -> RED to "✗ Order ${t.shortRef} did not print"
            Stage.STOPPED -> RED to "Printer stopped · ${t.note.ifEmpty { "check it" }}"
            Stage.PRINTING -> BLUE to (if (t.parts > 1) "Printing ${t.part} of ${t.parts}" else "Printing now")
            else -> BLUE to t.stage.label
        }
        val sub = when (t.stage) {
            Stage.FAILED -> t.note.ifEmpty { "The customer will be refunded" }
            Stage.DONE -> "${t.shortRef} · ${t.summary} · ${Live.todayText}"
            else -> "${t.amountLabel} · ${t.shortRef} · ${t.summary}"
        }
        header(c, card, dot, title, sub)
        // Paid › File › Printing › Done, like a delivery tracker.
        val strip = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(12), 0, dp(8)) }
        val names = listOf("Paid", "File", "Printing", "Done")
        names.forEachIndexed { i, name ->
            val step = i + 1
            val doneStep = step < t.stage.step || t.stage == Stage.DONE
            val now = step == t.stage.step && t.stage != Stage.DONE
            val color = when {
                t.stage == Stage.FAILED && now -> RED
                doneStep -> GREEN
                now -> if (t.stage == Stage.STOPPED) RED else BLUE
                else -> 0xFFCBD5E1.toInt()
            }
            strip.addView(TextView(c).apply {
                text = (if (doneStep) "✓ " else if (now) "● " else "○ ") + name
                textSize = 12.5f; setTextColor(color); gravity = Gravity.CENTER
                if (now || doneStep) typeface = Typeface.DEFAULT_BOLD
            }, LinearLayout.LayoutParams(0, -2, 1f))
        }
        card.addView(strip)
        card.addView(ProgressBar(c, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100; progress = t.percent; isIndeterminate = t.stage == Stage.QUEUED
            progressTintList = ColorStateList.valueOf(dot)
            progressBackgroundTintList = ColorStateList.valueOf(0xFFE2E8F0.toInt())
        }, LinearLayout.LayoutParams(-1, dp(8)))
    }

    private fun panelCard(c: Context, card: LinearLayout) {
        header(c, card, if (Live.printerOk) GREEN else RED, Live.todayText, Live.printerText)
        val active = Live.all().filter { it.active }
        card.addView(TextView(c).apply {
            textSize = 13.5f; setTextColor(INK); setPadding(0, dp(10), 0, dp(10))
            text = if (active.isEmpty()) "No orders right now. New orders pop up here."
                else active.take(4).joinToString("\n") { "• ${it.amountLabel} ${it.shortRef} — ${it.stage.label}" }
        })
        val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL }
        row.addView(pill(c, "All prints", 0xFFEFF6FF.toInt(), BLUE) {
            closeCard(); c.startActivity(Intent(c, OrdersActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }, LinearLayout.LayoutParams(0, dp(44), 1f).apply { marginEnd = dp(6) })
        row.addView(pill(c, "Open app", 0xFFF1F5F9.toInt(), INK) {
            closeCard(); c.startActivity(Intent(c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }, LinearLayout.LayoutParams(0, dp(44), 1f).apply { marginStart = dp(6) })
        card.addView(row)
    }

    private fun openUpi(c: Context) {
        val launch = Settings(c).upiPackageList.firstNotNullOfOrNull { c.packageManager.getLaunchIntentForPackage(it) }
        if (launch == null) { android.widget.Toast.makeText(c, "No UPI app found on this phone", android.widget.Toast.LENGTH_SHORT).show(); return }
        c.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    // ── Helpers ──
    @Suppress("DEPRECATION")
    private fun overlayType() = if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY else WindowManager.LayoutParams.TYPE_PHONE
    private fun dp(v: Int) = ((app?.resources?.displayMetrics?.density ?: 2f) * v).toInt()
    private fun screenW() = app?.resources?.displayMetrics?.widthPixels ?: 1080
    private fun screenH() = app?.resources?.displayMetrics?.heightPixels ?: 1920
    private fun statusBar(): Int {
        val r = app?.resources ?: return dp(24)
        val id = r.getIdentifier("status_bar_height", "dimen", "android")
        return if (id > 0) r.getDimensionPixelSize(id) else dp(24)
    }

    private const val INK = 0xFF0F172A.toInt()
    private const val MUTED = 0xFF64748B.toInt()
    private const val ORANGE = 0xFFF59E0B.toInt()
    private const val BLUE = 0xFF2563EB.toInt()
    private const val GREEN = 0xFF16A34A.toInt()
    private const val RED = 0xFFDC2626.toInt()

    /** The round bubble: dark circle, printer icon, coloured state ring, progress arc, badge. */
    private class BubbleView(c: Context) : View(c) {
        var state = READY
        var progress = 0
        var badge = 0
        private var pulseT = 0f
        private var anim: ValueAnimator? = null
        private val p = Paint(Paint.ANTI_ALIAS_FLAG)
        private val icon = c.getDrawable(R.drawable.ic_print)?.mutate()?.apply { setTint(Color.WHITE) }
        private val d = c.resources.displayMetrics.density

        fun pulse() {
            if (anim != null) return
            anim = ValueAnimator.ofFloat(0f, 1f).apply {
                duration = 1100; repeatCount = ValueAnimator.INFINITE
                addUpdateListener { pulseT = it.animatedValue as Float; invalidate() }
                start()
            }
        }
        fun stop() { anim?.cancel(); anim = null; pulseT = 0f }

        override fun onDraw(cv: Canvas) {
            val cx = width / 2f; val cy = height / 2f
            val r = 24 * d
            val color = when (state) { PAYING -> ORANGE; PRINTING -> BLUE; PROBLEM -> RED; else -> GREEN }
            if (state == PAYING) { // expanding ring
                p.style = Paint.Style.FILL; p.color = color; p.alpha = ((1 - pulseT) * 110).toInt()
                cv.drawCircle(cx, cy, r + pulseT * 11 * d, p)
                p.alpha = 255
            }
            p.style = Paint.Style.FILL; p.color = 0xEE0F172A.toInt()
            p.setShadowLayer(4 * d, 0f, 2 * d, 0x55000000)
            cv.drawCircle(cx, cy, r, p)
            p.clearShadowLayer()
            p.style = Paint.Style.STROKE; p.strokeWidth = 3.5f * d; p.strokeCap = Paint.Cap.ROUND
            val oval = RectF(cx - r + 2 * d, cy - r + 2 * d, cx + r - 2 * d, cy + r - 2 * d)
            if (state == PRINTING) {
                p.color = 0x552563EB; cv.drawArc(oval, 0f, 360f, false, p)
                p.color = color; cv.drawArc(oval, -90f, 360f * progress.coerceIn(5, 100) / 100f, false, p)
            } else { p.color = color; cv.drawArc(oval, 0f, 360f, false, p) }
            icon?.let { val s = (13 * d).toInt(); it.setBounds((cx - s).toInt(), (cy - s).toInt(), (cx + s).toInt(), (cy + s).toInt()); it.draw(cv) }
            if (badge > 0) {
                val bx = cx + r * 0.72f; val by = cy - r * 0.72f
                p.style = Paint.Style.FILL; p.color = RED; cv.drawCircle(bx, by, 9 * d, p)
                p.style = Paint.Style.STROKE; p.strokeWidth = 2 * d; p.color = Color.WHITE; cv.drawCircle(bx, by, 9 * d, p)
                p.style = Paint.Style.FILL; p.textSize = 11 * d; p.typeface = Typeface.DEFAULT_BOLD; p.textAlign = Paint.Align.CENTER
                cv.drawText(if (badge > 9) "9+" else badge.toString(), bx, by + 4 * d, p)
            }
        }

        companion object { const val READY = 0; const val PRINTING = 1; const val PAYING = 2; const val PROBLEM = 3 }
    }
}
