package com.qrprint.bridge

import android.os.Handler
import android.os.Looper
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Live status shared between the background service and the screen. */
object BridgeStatus {
    @Volatile var headline: String = "Stopped"
        private set
    private val lines = ArrayDeque<String>()
    private val listeners = mutableSetOf<() -> Unit>()
    private val main = Handler(Looper.getMainLooper())
    private val clock = SimpleDateFormat("HH:mm:ss", Locale.US)

    fun setHeadline(text: String) { headline = text; notifyListeners() }

    fun log(text: String) {
        synchronized(lines) {
            lines.addFirst("${clock.format(Date())}  $text")
            while (lines.size > 200) lines.removeLast()
        }
        notifyListeners()
    }

    fun logText(): String = synchronized(lines) { lines.joinToString("\n") }

    fun listen(l: () -> Unit) { main.post { listeners += l } }
    fun unlisten(l: () -> Unit) { main.post { listeners -= l } }

    private fun notifyListeners() { main.post { listeners.toList().forEach { it() } } }
}
