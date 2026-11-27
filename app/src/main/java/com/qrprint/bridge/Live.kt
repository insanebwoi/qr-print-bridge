package com.qrprint.bridge

import android.content.Context
import android.os.Handler
import android.os.Looper

/** Where an order is, like a food-delivery tracker: Paying → Paid → File → Printing → Done. */
enum class Stage(val label: String, val step: Int) {
    PAYING("Customer is paying", 0),
    QUEUED("Paid · starting soon", 1),
    DOWNLOADING("Getting the file", 1),
    PREPARING("Preparing pages", 2),
    PRINTING("Printing", 3),
    STOPPED("Printer stopped", 3),
    DONE("Printed", 4),
    FAILED("Could not print", 4),
}

/** One order on its way through the bridge. */
data class Track(
    val id: String,
    val amountText: String,
    val ref: String,
    val summary: String,
    val stage: Stage,
    val part: Int = 0,
    val parts: Int = 0,
    val note: String = "",
    val startedAt: Long = System.currentTimeMillis(),
    val payExpires: Long = 0,
    val demo: Boolean = false,
) {
    val shortRef get() = ref.ifEmpty { id.takeLast(6).uppercase() }
    val active get() = stage != Stage.DONE && stage != Stage.FAILED
    /** 0–100 for progress bars. */
    val percent: Int get() = when (stage) {
        Stage.PAYING -> 0
        Stage.QUEUED -> 10
        Stage.DOWNLOADING -> 25
        Stage.PREPARING -> 45
        Stage.PRINTING, Stage.STOPPED -> if (parts > 0) 60 + 35 * (part - 1).coerceAtLeast(0) / parts else 70
        Stage.DONE, Stage.FAILED -> 100
    }
    val amountLabel get() = if (amountText.isBlank() || amountText == "0.00") "Free" else "₹$amountText"
}

enum class LiveEvent { NEW_PAYMENT, UPDATE, DONE, FAILED, GONE, PRINTER, TODAY }

/**
 * Live state shared by the notifications, the floating pop-up and the full-screen alert.
 * Changes can come from any thread; listeners always run on the main thread.
 */
object Live {
    private val main = Handler(Looper.getMainLooper())
    private val tracks = LinkedHashMap<String, Track>()
    private val listeners = mutableListOf<(LiveEvent, Track?) -> Unit>()
    @Volatile private var started = false

    @Volatile var printerOk = true; private set
    @Volatile var printerText = "Printer ready"; private set
    @Volatile var todayPrints = 0; private set
    @Volatile var todayPaise = 0L; private set

    /** Connects the notifications once per app process. */
    fun init(ctx: Context) {
        if (started) return
        started = true
        val app = ctx.applicationContext
        listen { e, t -> OrderAlerts.onEvent(app, e, t) }
        main.postDelayed(::prune, 30_000)
    }

    /**
     * Drops orders that will never move on here: a paid order the printer never collected
     * (the server refunds it) and an unanswered demo. Real "paying" orders are cleared by the bridge.
     */
    private fun prune() {
        val now = System.currentTimeMillis()
        val dead = synchronized(tracks) {
            tracks.values.filter {
                (it.stage == Stage.QUEUED && now - it.startedAt > 20 * 60_000) ||
                    (it.stage == Stage.STOPPED && now - it.startedAt > 60 * 60_000) ||
                    (it.demo && it.stage == Stage.PAYING && it.payExpires in 1 until now)
            }.onEach { tracks.remove(it.id) }
        }
        dead.forEach { emit(LiveEvent.GONE, it) }
        main.postDelayed(::prune, 30_000)
    }

    fun listen(l: (LiveEvent, Track?) -> Unit) = main.post { listeners += l }
    fun unlisten(l: (LiveEvent, Track?) -> Unit) = main.post { listeners -= l }

    fun all(): List<Track> = synchronized(tracks) { tracks.values.toList() }
    fun get(id: String): Track? = synchronized(tracks) { tracks[id] }
    fun paying(): List<Track> = all().filter { it.stage == Stage.PAYING }
    fun printing(): Track? = all().lastOrNull { it.active && it.stage != Stage.PAYING }

    /** A customer reached the UPI screen. */
    fun payment(o: OrderRow, demo: Boolean = false) {
        val t = Track(o.id, o.amountText, o.ref, o.summary, Stage.PAYING, payExpires = o.payExpires, demo = demo)
        val isNew = synchronized(tracks) { val had = tracks[o.id]?.stage == Stage.PAYING; tracks[o.id] = t; !had }
        emit(if (isNew) LiveEvent.NEW_PAYMENT else LiveEvent.UPDATE, t)
    }

    /** Rings again for an order that is still waiting (e.g. the answer could not be sent). */
    fun ringAgain(id: String) {
        val t = get(id)?.takeIf { it.stage == Stage.PAYING } ?: return
        emit(LiveEvent.NEW_PAYMENT, t)
    }

    /** The customer left or the payment was matched elsewhere; drops the order only if it was still "paying". */
    fun paymentGone(id: String) {
        val t = synchronized(tracks) { tracks[id]?.takeIf { it.stage == Stage.PAYING }?.also { tracks.remove(id) } } ?: return
        emit(LiveEvent.GONE, t)
    }

    /** Moves an order to a new stage. [order] fills in the amount and details the first time an order is seen. */
    fun stage(id: String, stage: Stage, part: Int = 0, parts: Int = 0, note: String = "", order: OrderRow? = null) {
        val t = synchronized(tracks) {
            val old = tracks[id]
            val base = old ?: Track(id, order?.amountText ?: "", order?.ref ?: "", order?.summary ?: "Print order", stage, demo = id.startsWith(DEMO))
            val next = base.copy(
                stage = stage, part = part, parts = parts, note = note,
                amountText = order?.amountText ?: base.amountText, ref = order?.ref?.ifEmpty { null } ?: base.ref,
                summary = order?.summary ?: base.summary,
                startedAt = if (old == null || old.stage == Stage.PAYING) System.currentTimeMillis() else base.startedAt,
            )
            tracks[id] = next
            next
        }
        when (stage) {
            Stage.DONE -> { emit(LiveEvent.DONE, t); forgetLater(id) }
            Stage.FAILED -> { emit(LiveEvent.FAILED, t); forgetLater(id) }
            else -> emit(LiveEvent.UPDATE, t)
        }
    }

    fun printer(ok: Boolean, text: String) {
        val changed = ok != printerOk || text != printerText
        printerOk = ok; printerText = text
        if (changed) emit(LiveEvent.PRINTER, null)
    }

    fun today(prints: Int, paise: Long) {
        if (prints == todayPrints && paise == todayPaise) return
        todayPrints = prints; todayPaise = paise
        emit(LiveEvent.TODAY, null)
    }

    val todayText get() = "Today ₹${todayPaise / 100} · $todayPrints print${if (todayPrints == 1) "" else "s"}"

    private fun forgetLater(id: String) = main.postDelayed({
        val t = synchronized(tracks) { tracks[id]?.takeIf { !it.active }?.also { tracks.remove(id) } }
        if (t != null) emit(LiveEvent.GONE, t)
    }, 8_000)

    private fun emit(e: LiveEvent, t: Track?) = main.post { listeners.toList().forEach { runCatching { it(e, t) } } }

    // ── Demo order, so the owner can see and hear the alerts without a real customer ──
    const val DEMO = "demo-"

    fun startDemo() {
        val id = DEMO + System.currentTimeMillis().toString().takeLast(5)
        payment(
            OrderRow(id, "awaiting_payment", 1200, "12.00", "DEMO", "upi", 1, 1, true, "idcard", "aadhaar.jpg", "",
                System.currentTimeMillis(), System.currentTimeMillis() + 3 * 60_000),
            demo = true,
        )
    }

    /** What happens after "Received" on a demo order: the tracker runs through the stages. */
    fun runDemo(id: String, received: Boolean) {
        if (!received) { paymentGone(id); return }
        val steps = listOf(
            0L to { stage(id, Stage.QUEUED) },
            1500L to { stage(id, Stage.DOWNLOADING) },
            3000L to { stage(id, Stage.PREPARING) },
            4500L to { stage(id, Stage.PRINTING, 1, 1) },
            9000L to { stage(id, Stage.DONE) },
        )
        for ((delay, step) in steps) main.postDelayed(step, delay)
    }
}
