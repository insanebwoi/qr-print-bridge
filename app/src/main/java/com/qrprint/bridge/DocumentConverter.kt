package com.qrprint.bridge

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import java.io.BufferedOutputStream
import java.io.File

/** One document ready to send to the printer as a single IPP job. */
data class PreparedDocument(val file: File, val format: String, val copies: Int)

/**
 * Turns the print-ready PDF from the server into whatever the printer accepts:
 *  1. the PDF itself, if the printer reads PDF;
 *  2. PWG Raster (all Mopria printers must accept this), rendered on the phone;
 *  3. one JPEG per page, as a last resort.
 * Every page is scaled to fit the chosen paper, keeping its shape, and centred (turned if that fits better).
 */
class DocumentConverter(private val workDir: File) {

    fun prepare(pdf: File, printer: PrinterInfo, copies: Int, wantColor: Boolean, paper: Paper = Paper.A4): List<PreparedDocument> {
        val color = wantColor && printer.colorModes.any { it == "color" || it.startsWith("auto") }
        val copiesFit = copies <= printer.maxCopies
        val formats = printer.formats

        return when {
            "application/pdf" in formats ->
                if (copiesFit) listOf(PreparedDocument(pdf, "application/pdf", copies))
                else List(copies) { PreparedDocument(pdf, "application/pdf", 1) }

            "image/pwg-raster" in formats -> {
                val dpi = pickDpi(printer.rasterResolutions)
                // If the printer can't do copies itself, repeat the pages inside the file.
                val out = File(workDir, "${pdf.nameWithoutExtension}.pwg")
                toPwgRaster(pdf, out, dpi, color, if (copiesFit) 1 else copies, paper)
                listOf(PreparedDocument(out, "image/pwg-raster", if (copiesFit) copies else 1))
            }

            "image/jpeg" in formats ->
                toJpegPages(pdf, 200, paper).flatMap { page ->
                    if (copiesFit) listOf(PreparedDocument(page, "image/jpeg", copies))
                    else List(copies) { PreparedDocument(page, "image/jpeg", 1) }
                }

            else -> throw IppException("Printer accepts none of PDF, PWG Raster or JPEG. It accepts: ${formats.joinToString()}")
        }
    }

    private fun pickDpi(supported: List<String>): Int {
        val dpis = supported.mapNotNull { it.substringBefore('x').toIntOrNull() }.distinct().sorted()
        return when {
            dpis.isEmpty() -> 300
            300 in dpis -> 300
            else -> dpis.firstOrNull { it >= 300 } ?: dpis.last()
        }
    }

    private inline fun <T> openPdf(pdf: File, block: (PdfRenderer) -> T): T {
        val fd = ParcelFileDescriptor.open(pdf, ParcelFileDescriptor.MODE_READ_ONLY)
        return PdfRenderer(fd).use(block)
    }

    /** Matrix that maps a PDF page (in points) to fit and centre on the sheet; landscape pages are turned. */
    private fun fitMatrix(pageW: Int, pageH: Int, outW: Int, outH: Int): Matrix {
        // PdfRenderer page sizes are in points (1/72 inch).
        val turn = (pageW > pageH) != (outW > outH) && pageW != pageH
        val w = if (turn) pageH else pageW
        val h = if (turn) pageW else pageH
        val scale = minOf(outW.toFloat() / w, outH.toFloat() / h)
        return Matrix().apply {
            if (turn) { setRotate(90f); postTranslate(pageH.toFloat(), 0f) } // now w × h, upright on the sheet
            postScale(scale, scale)
            postTranslate((outW - w * scale) / 2f, (outH - h * scale) / 2f)
        }
    }

    fun toPwgRaster(pdf: File, out: File, dpi: Int, color: Boolean, times: Int, paper: Paper = Paper.A4) {
        val (w, h) = paper.pixels(dpi)
        val band = 128 // render 128 rows at a time so old phones don't run out of memory
        val bitmap = Bitmap.createBitmap(w, band, Bitmap.Config.ARGB_8888)
        val pixels = IntArray(w)
        val bpp = if (color) 3 else 1
        try {
            openPdf(pdf) { renderer ->
                val total = renderer.pageCount * times
                BufferedOutputStream(out.outputStream(), 256 * 1024).use { stream ->
                    val writer = PwgRasterWriter(stream)
                    writer.start()
                    repeat(times) {
                        for (p in 0 until renderer.pageCount) {
                            renderer.openPage(p).use { page ->
                                writer.beginPage(w, h, dpi, color, total, paper.media)
                                val base = fitMatrix(page.width, page.height, w, h)
                                var top = 0
                                while (top < h) {
                                    bitmap.eraseColor(Color.WHITE)
                                    val m = Matrix(base).apply { postTranslate(0f, -top.toFloat()) }
                                    page.render(bitmap, null, m, PdfRenderer.Page.RENDER_MODE_FOR_PRINT)
                                    val rows = minOf(band, h - top)
                                    for (y in 0 until rows) {
                                        bitmap.getPixels(pixels, 0, w, 0, y, w, 1)
                                        val line = ByteArray(w * bpp)
                                        for (x in 0 until w) {
                                            val c = pixels[x]
                                            val r = (c shr 16) and 0xFF; val g = (c shr 8) and 0xFF; val b = c and 0xFF
                                            if (color) {
                                                line[x * 3] = r.toByte(); line[x * 3 + 1] = g.toByte(); line[x * 3 + 2] = b.toByte()
                                            } else {
                                                line[x] = ((r * 299 + g * 587 + b * 114) / 1000).toByte()
                                            }
                                        }
                                        writer.writeLine(line)
                                    }
                                    top += rows
                                }
                            }
                        }
                    }
                    writer.finish()
                }
            }
        } finally {
            bitmap.recycle()
        }
    }

    fun toJpegPages(pdf: File, dpi: Int, paper: Paper = Paper.A4): List<File> {
        val (w, h) = paper.pixels(dpi)
        val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        try {
            return openPdf(pdf) { renderer ->
                (0 until renderer.pageCount).map { p ->
                    renderer.openPage(p).use { page ->
                        bitmap.eraseColor(Color.WHITE)
                        page.render(bitmap, null, fitMatrix(page.width, page.height, w, h), PdfRenderer.Page.RENDER_MODE_FOR_PRINT)
                    }
                    File(workDir, "${pdf.nameWithoutExtension}-p${p + 1}.jpg").also { f ->
                        f.outputStream().use { bitmap.compress(Bitmap.CompressFormat.JPEG, 92, it) }
                    }
                }
            }
        } finally {
            bitmap.recycle()
        }
    }
}
