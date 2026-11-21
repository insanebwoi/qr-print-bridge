package com.qrprint.bridge

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.nio.ByteBuffer

class EncodingTest {

    /** Decodes PWG Raster lines back to pixels, following the spec, to check the encoder. */
    private fun decode(bytes: ByteArray, w: Int, h: Int, bpp: Int): List<ByteArray> {
        var i = 4 + PwgRasterWriter.HEADER_SIZE // "RaS2" + one page header
        val lines = mutableListOf<ByteArray>()
        while (lines.size < h) {
            val repeat = (bytes[i++].toInt() and 0xFF) + 1
            val line = ByteArray(w * bpp)
            var x = 0
            while (x < w) {
                val c = bytes[i++].toInt() and 0xFF
                if (c < 128) {
                    val px = bytes.copyOfRange(i, i + bpp); i += bpp
                    repeat(c + 1) { px.copyInto(line, (x + it) * bpp) }
                    x += c + 1
                } else {
                    val n = 257 - c
                    bytes.copyInto(line, x * bpp, i, i + n * bpp); i += n * bpp; x += n
                }
            }
            repeat(repeat) { lines += line }
        }
        assertEquals("no bytes left over", bytes.size, i)
        return lines
    }

    @Test fun pwgRoundTripGrey() {
        val w = 300; val h = 7
        val rnd = java.util.Random(1)
        val input = List(h) { y ->
            when (y) {
                0, 1, 2 -> ByteArray(w) { 0xFF.toByte() }        // repeated blank lines
                3 -> ByteArray(w) { (rnd.nextInt(256)).toByte() } // noisy line: literal runs
                4 -> ByteArray(w) { if (it % 2 == 0) 0 else 9 }   // alternating
                else -> ByteArray(w) { if (it < 150) 0 else 255.toByte() } // two long runs
            }
        }
        val out = ByteArrayOutputStream()
        PwgRasterWriter(out).apply {
            start(); beginPage(w, h, 300, false, 1); input.forEach { writeLine(it) }; finish()
        }
        val bytes = out.toByteArray()
        assertEquals("RaS2", String(bytes, 0, 4))
        val decoded = decode(bytes, w, h, 1)
        input.indices.forEach { assertArrayEquals("line $it", input[it], decoded[it]) }
    }

    @Test fun pwgRoundTripColourWithSinglePixels() {
        val w = 5; val h = 1
        val line = byteArrayOf(1, 2, 3, 1, 2, 3, 9, 9, 9, 4, 5, 6, 7, 8, 9)
        val out = ByteArrayOutputStream()
        PwgRasterWriter(out).apply { start(); beginPage(w, h, 300, true, 1); writeLine(line); finish() }
        assertArrayEquals(line, decode(out.toByteArray(), w, h, 3)[0])
    }

    @Test fun pwgHeaderFields() {
        val hdr = ByteBuffer.wrap(PwgRasterWriter.header(2480, 3508, 300, false, 2))
        assertEquals(2480, hdr.getInt(372))
        assertEquals(3508, hdr.getInt(376))
        assertEquals(2480, hdr.getInt(392)) // bytes per line, grey
        assertEquals(18, hdr.getInt(400))   // sGray
        assertEquals(595, hdr.getInt(352))  // A4 width in points
        assertEquals(2, hdr.getInt(452))
    }

    @Test fun ippResponseParsing() {
        val b = ByteArrayOutputStream()
        val d = DataOutputStream(b)
        fun attr(tag: Int, name: String, value: ByteArray) {
            d.writeByte(tag); d.writeShort(name.length); d.writeBytes(name); d.writeShort(value.size); d.write(value)
        }
        d.writeShort(0x0101); d.writeShort(0x0000); d.writeInt(1)
        d.writeByte(IppTag.OPERATION)
        attr(IppTag.CHARSET, "attributes-charset", "utf-8".toByteArray())
        d.writeByte(IppTag.PRINTER)
        attr(IppTag.ENUM, "printer-state", byteArrayOf(0, 0, 0, 3))
        attr(IppTag.MIME, "document-format-supported", "application/octet-stream".toByteArray())
        attr(IppTag.MIME, "", "image/pwg-raster".toByteArray()) // additional value
        attr(IppTag.KEYWORD, "printer-state-reasons", "media-empty-error".toByteArray())
        attr(IppTag.RANGE, "copies-supported", byteArrayOf(0, 0, 0, 1, 0, 0, 0, 99))
        d.writeByte(IppTag.END)

        val r = IppResponse.parse(ByteArrayInputStream(b.toByteArray()))
        assertEquals(true, r.ok)
        assertEquals(3, r.int("printer-state"))
        assertEquals(listOf("application/octet-stream", "image/pwg-raster"), r.strings("document-format-supported"))
        assertEquals(1..99, r.attr("copies-supported").first())
        val info = PrinterInfo("p", 3, r.strings("printer-state-reasons"), emptyList(), emptyList(), emptyList(), 99)
        assertEquals(false, info.ready) // paper out blocks printing
    }
}
