package com.qrprint.bridge

import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Writes PWG Raster (PWG 5102.4), the image format every Mopria / IPP Everywhere
 * printer must accept. Pages are sent as compressed lines of pixels, so the
 * printer needs no PDF support of its own.
 *
 * Usage: start(), then for each page beginPage() + writeLine() for every row.
 * Lines are 8-bit grey (1 byte per pixel) or 8-bit sRGB (3 bytes per pixel).
 */
class PwgRasterWriter(private val out: OutputStream) {
    private var width = 0
    private var height = 0
    private var bpp = 1
    private var linesWritten = 0
    private var pending: ByteArray? = null
    private var pendingRepeat = 0

    fun start() { out.write("RaS2".toByteArray(Charsets.US_ASCII)) }

    fun beginPage(widthPx: Int, heightPx: Int, dpi: Int, color: Boolean, totalPages: Int, media: String = "iso_a4_210x297mm") {
        check(linesWritten == height) { "previous page has ${height - linesWritten} lines missing" }
        width = widthPx; height = heightPx; bpp = if (color) 3 else 1; linesWritten = 0
        out.write(header(widthPx, heightPx, dpi, color, totalPages, media))
    }

    fun writeLine(line: ByteArray) {
        require(line.size == width * bpp) { "line is ${line.size} bytes, expected ${width * bpp}" }
        val prev = pending
        if (prev != null && pendingRepeat < 256 && prev.contentEquals(line)) {
            pendingRepeat++
        } else {
            flushLine()
            pending = line.copyOf(); pendingRepeat = 1
        }
        linesWritten++
        if (linesWritten == height) flushLine()
    }

    fun finish() { flushLine(); out.flush() }

    private fun flushLine() {
        val line = pending ?: return
        out.write(pendingRepeat - 1) // how many extra times this line repeats
        encodePixels(line)
        pending = null; pendingRepeat = 0
    }

    /** PackBits-style runs: 0..127 = repeat next pixel n+1 times, 129..255 = 257-n literal pixels follow. */
    private fun encodePixels(line: ByteArray) {
        val count = line.size / bpp
        var i = 0
        while (i < count) {
            if (i + 1 < count && same(line, i, i + 1)) {
                var run = 2
                while (i + run < count && run < 128 && same(line, i, i + run)) run++
                out.write(run - 1)
                out.write(line, i * bpp, bpp)
                i += run
            } else {
                var run = 1
                while (i + run < count && run < 128 && !(i + run + 1 < count && same(line, i + run, i + run + 1))) run++
                if (run == 1) {
                    out.write(0) // a single pixel is written as a repeat of 1
                } else {
                    out.write(257 - run)
                }
                out.write(line, i * bpp, run * bpp)
                i += run
            }
        }
    }

    private fun same(line: ByteArray, a: Int, b: Int): Boolean {
        for (k in 0 until bpp) if (line[a * bpp + k] != line[b * bpp + k]) return false
        return true
    }

    companion object {
        const val HEADER_SIZE = 1796

        fun header(w: Int, h: Int, dpi: Int, color: Boolean, totalPages: Int, media: String = "iso_a4_210x297mm"): ByteArray {
            val b = ByteBuffer.allocate(HEADER_SIZE).order(ByteOrder.BIG_ENDIAN)
            fun str(offset: Int, s: String) { s.toByteArray(Charsets.US_ASCII).forEachIndexed { i, c -> b.put(offset + i, c) } }
            fun u32(offset: Int, v: Int) { b.putInt(offset, v) }
            str(0, "PwgRaster")
            str(128, "stationery")             // MediaType
            u32(276, dpi); u32(280, dpi)       // HWResolution
            u32(340, 1)                        // NumCopies (copies are set on the IPP job)
            u32(352, (w * 72L / dpi).toInt())  // PageSize in points
            u32(356, (h * 72L / dpi).toInt())
            u32(372, w); u32(376, h)           // Width, Height in pixels
            u32(384, 8)                        // BitsPerColor
            u32(388, if (color) 24 else 8)     // BitsPerPixel
            u32(392, w * (if (color) 3 else 1))// BytesPerLine
            u32(396, 0)                        // ColorOrder: chunky
            u32(400, if (color) 19 else 18)    // ColorSpace: 19 sRGB, 18 sGray
            u32(420, if (color) 3 else 1)      // NumColors
            u32(452, totalPages)               // TotalPageCount
            u32(456, 1); u32(460, 1)           // Cross/Feed transform
            u32(484, 0)                        // PrintQuality: default
            str(1732, media.take(63))          // PageSizeName
            return b.array()
        }

        /** A4 page size in pixels at the given resolution. */
        fun a4Pixels(dpi: Int) = Pair(Math.round(210.0 / 25.4 * dpi).toInt(), Math.round(297.0 / 25.4 * dpi).toInt())
    }
}
