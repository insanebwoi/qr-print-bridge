package com.qrprint.bridge

/** A sheet size, named the IPP/PWG way (e.g. iso_a3_297x420mm, na_letter_8.5x11in). */
data class Paper(val media: String, val widthMm: Double, val heightMm: Double) {
    val label: String get() = media.split('_').getOrElse(1) { media }.uppercase()

    /** Size in pixels at the given resolution. */
    fun pixels(dpi: Int) = Pair(Math.round(widthMm / 25.4 * dpi).toInt(), Math.round(heightMm / 25.4 * dpi).toInt())

    companion object {
        val A4 = Paper("iso_a4_210x297mm", 210.0, 297.0)

        /** Reads the size from the name; anything unreadable falls back to A4. */
        fun fromMedia(name: String?): Paper {
            val m = Regex("""_(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(mm|in)$""").find(name ?: "") ?: return A4
            val k = if (m.groupValues[3] == "in") 25.4 else 1.0
            val w = m.groupValues[1].toDouble() * k
            val h = m.groupValues[2].toDouble() * k
            return if (w in 50.0..500.0 && h in 50.0..700.0) Paper(name!!, w, h) else A4
        }
    }
}
