package com.qrprint.bridge

import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * A small IPP (Internet Printing Protocol) client.
 *
 * IPP is the standard way phones and computers send jobs to network printers
 * (it is what Mopria and AirPrint use underneath). Sending the job ourselves,
 * instead of through Android's print screen, is what lets the bridge print
 * with nobody touching the phone.
 */
object IppTag {
    // Group delimiters
    const val OPERATION = 0x01
    const val JOB = 0x02
    const val END = 0x03
    const val PRINTER = 0x04
    const val UNSUPPORTED = 0x05

    // Value tags
    const val INTEGER = 0x21
    const val BOOLEAN = 0x22
    const val ENUM = 0x23
    const val OCTET = 0x30
    const val RANGE = 0x33
    const val TEXT = 0x41
    const val NAME = 0x42
    const val KEYWORD = 0x44
    const val URI = 0x45
    const val CHARSET = 0x47
    const val LANGUAGE = 0x48
    const val MIME = 0x49
    const val RESOLUTION = 0x32
}

object IppOp {
    const val PRINT_JOB = 0x0002
    const val GET_JOB_ATTRIBUTES = 0x0009
    const val GET_PRINTER_ATTRIBUTES = 0x000B
}

/** Builds the binary body of an IPP request. */
class IppRequest(private val operation: Int, private val requestId: Int) {
    private val out = ByteArrayOutputStream()
    private val data = DataOutputStream(out)

    init {
        data.writeShort(0x0101) // IPP version 1.1
        data.writeShort(operation)
        data.writeInt(requestId)
    }

    fun group(tag: Int): IppRequest { data.writeByte(tag); return this }

    private fun raw(tag: Int, name: String, value: ByteArray) {
        val n = name.toByteArray(Charsets.UTF_8)
        data.writeByte(tag)
        data.writeShort(n.size); data.write(n)
        data.writeShort(value.size); data.write(value)
    }

    fun string(tag: Int, name: String, vararg values: String): IppRequest {
        values.forEachIndexed { i, v -> raw(tag, if (i == 0) name else "", v.toByteArray(Charsets.UTF_8)) }
        return this
    }

    fun integer(tag: Int, name: String, value: Int): IppRequest {
        raw(tag, name, byteArrayOf((value ushr 24).toByte(), (value ushr 16).toByte(), (value ushr 8).toByte(), value.toByte()))
        return this
    }

    /** The standard first three operation attributes every request needs. */
    fun header(printerUri: String): IppRequest = group(IppTag.OPERATION)
        .string(IppTag.CHARSET, "attributes-charset", "utf-8")
        .string(IppTag.LANGUAGE, "attributes-natural-language", "en")
        .string(IppTag.URI, "printer-uri", printerUri)

    fun bytes(): ByteArray { data.writeByte(IppTag.END); data.flush(); return out.toByteArray() }
}

/** A parsed IPP response. Attribute values are decoded to String / Int / Boolean / IntRange. */
class IppResponse(val status: Int, val groups: List<Pair<Int, Map<String, List<Any>>>>) {
    val ok get() = status in 0x0000..0x00FF

    fun attr(name: String): List<Any> = groups.firstNotNullOfOrNull { it.second[name] } ?: emptyList()
    fun string(name: String): String? = attr(name).firstOrNull() as? String
    fun int(name: String): Int? = attr(name).firstOrNull() as? Int
    fun strings(name: String): List<String> = attr(name).filterIsInstance<String>()
    fun ints(name: String): List<Int> = attr(name).filterIsInstance<Int>()

    companion object {
        fun parse(input: InputStream): IppResponse {
            val d = DataInputStream(input)
            d.readUnsignedShort() // version
            val status = d.readUnsignedShort()
            d.readInt() // request id
            val groups = mutableListOf<Pair<Int, MutableMap<String, MutableList<Any>>>>()
            var current: MutableMap<String, MutableList<Any>>? = null
            var lastName = ""
            while (true) {
                val tag = d.read()
                if (tag < 0 || tag == IppTag.END) break
                if (tag < 0x10) { // start of a new attribute group
                    current = mutableMapOf(); groups += tag to current; continue
                }
                val name = ByteArray(d.readUnsignedShort()).also { d.readFully(it) }.toString(Charsets.UTF_8)
                val value = ByteArray(d.readUnsignedShort()).also { d.readFully(it) }
                if (name.isNotEmpty()) lastName = name
                val decoded: Any = when (tag) {
                    IppTag.INTEGER, IppTag.ENUM -> if (value.size == 4) toInt(value, 0) else 0
                    IppTag.BOOLEAN -> value.isNotEmpty() && value[0].toInt() != 0
                    IppTag.RANGE -> if (value.size == 8) toInt(value, 0)..toInt(value, 4) else 0..0
                    IppTag.RESOLUTION -> if (value.size == 9) "${toInt(value, 0)}x${toInt(value, 4)}" else ""
                    else -> value.toString(Charsets.UTF_8)
                }
                val map = current ?: mutableMapOf<String, MutableList<Any>>().also { current = it; groups += 0 to it }
                map.getOrPut(lastName) { mutableListOf() } += decoded
            }
            return IppResponse(status, groups)
        }

        private fun toInt(b: ByteArray, o: Int) =
            ((b[o].toInt() and 0xFF) shl 24) or ((b[o + 1].toInt() and 0xFF) shl 16) or
                ((b[o + 2].toInt() and 0xFF) shl 8) or (b[o + 3].toInt() and 0xFF)
    }
}

/** One ink tank / cartridge / toner. level is 0-100, or -1/-2/-3 when the printer can't tell. */
data class Marker(val name: String, val color: String, val type: String, val level: Int, val low: Int)

/** What the printer told us about itself. */
data class PrinterInfo(
    val name: String,
    val state: Int,                 // 3 = idle, 4 = printing, 5 = stopped
    val reasons: List<String>,      // e.g. media-empty, media-jam, marker-supply-low
    val formats: List<String>,      // document formats it accepts
    val colorModes: List<String>,
    val rasterResolutions: List<String>,
    val maxCopies: Int,
    val markers: List<Marker> = emptyList(),
    val media: List<String> = emptyList(),   // paper sizes it supports, e.g. iso_a4_210x297mm
    val stateMessage: String = "",
    val uuid: String = "",                   // printer-uuid: stays the same when the IP address changes
    val upTime: Int = -1,                    // printer-up-time in seconds: goes back down when the printer restarts
) {
    /** Reasons that mean a job would not print right now. */
    val blockingReasons: List<String>
        get() = reasons.filter { r ->
            listOf("media-empty", "media-needed", "media-jam", "door-open", "cover-open",
                "marker-supply-empty", "toner-empty", "offline", "shutdown", "paused", "input-tray-missing")
                .any { r.startsWith(it) }
        }

    val ready get() = state != 5 && blockingReasons.isEmpty()
}

class IppClient(host: String, port: Int = 631, path: String = "ipp/print", private val connectTimeoutMs: Int = 10_000) {
    private val httpUrl = "http://$host:$port/${path.trimStart('/')}"
    val printerUri = "ipp://$host:$port/${path.trimStart('/')}"
    private var requestId = 1

    fun getPrinterInfo(): PrinterInfo {
        val req = IppRequest(IppOp.GET_PRINTER_ATTRIBUTES, requestId++)
            .header(printerUri)
            .string(IppTag.KEYWORD, "requested-attributes",
                "printer-name", "printer-make-and-model", "printer-state", "printer-state-reasons",
                "document-format-supported", "print-color-mode-supported",
                "pwg-raster-document-resolution-supported", "copies-supported",
                "marker-names", "marker-colors", "marker-types", "marker-levels", "marker-low-levels",
                "printer-state-message", "media-supported", "printer-uuid", "printer-up-time")
            .bytes()
        val res = send(req, null)
        if (!res.ok) throw IppException("Printer refused the status request (0x%04x)".format(res.status))
        val copies = res.attr("copies-supported").firstOrNull()
        return PrinterInfo(
            name = res.string("printer-make-and-model") ?: res.string("printer-name") ?: "Printer",
            state = res.int("printer-state") ?: 3,
            reasons = res.strings("printer-state-reasons").filter { it != "none" },
            formats = res.strings("document-format-supported"),
            colorModes = res.strings("print-color-mode-supported"),
            rasterResolutions = res.strings("pwg-raster-document-resolution-supported"),
            maxCopies = when (copies) { is IntRange -> copies.last; is Int -> copies; else -> 1 },
            markers = markers(res),
            stateMessage = res.string("printer-state-message") ?: "",
            media = res.strings("media-supported"),
            uuid = res.string("printer-uuid") ?: "",
            upTime = res.int("printer-up-time") ?: -1,
        )
    }

    /** Ink levels, from the standard marker-* attributes (most network printers send them). */
    private fun markers(res: IppResponse): List<Marker> {
        val levels = res.ints("marker-levels")
        val names = res.strings("marker-names")
        val colors = res.strings("marker-colors")
        val types = res.strings("marker-types")
        val lows = res.ints("marker-low-levels")
        return levels.indices.map { i ->
            Marker(
                name = names.getOrElse(i) { "Ink ${i + 1}" },
                color = colors.getOrElse(i) { "" },
                type = types.getOrElse(i) { "" },
                level = levels[i],
                low = lows.getOrElse(i) { 10 },
            )
        }
    }

    /** Sends one document; returns the printer's job id. */
    fun printJob(document: File, format: String, jobName: String, copies: Int, color: Boolean, media: String = Paper.A4.media): Int {
        val attrs = IppRequest(IppOp.PRINT_JOB, requestId++)
            .header(printerUri)
            .string(IppTag.NAME, "requesting-user-name", "qr-print-bridge")
            .string(IppTag.NAME, "job-name", jobName)
            .string(IppTag.MIME, "document-format", format)
            .group(IppTag.JOB)
            .also { if (copies > 1) it.integer(IppTag.INTEGER, "copies", copies) }
            .string(IppTag.KEYWORD, "print-color-mode", if (color) "color" else "monochrome")
            .string(IppTag.KEYWORD, "media", media)
            .bytes()
        val res = send(attrs, document)
        if (!res.ok) throw IppException("Printer rejected the job (0x%04x)".format(res.status))
        return res.int("job-id") ?: throw IppException("Printer gave no job id")
    }

    /**
     * IPP job states: 3 pending, 4 held, 5 processing, 6 stopped, 7 canceled, 8 aborted, 9 completed.
     * [JOB_UNKNOWN] when the printer has no such job (finished long ago, or the printer restarted).
     */
    fun jobState(jobId: Int): Int {
        val req = IppRequest(IppOp.GET_JOB_ATTRIBUTES, requestId++)
            .header(printerUri)
            .integer(IppTag.INTEGER, "job-id", jobId)
            .string(IppTag.KEYWORD, "requested-attributes", "job-state")
            .bytes()
        val res = send(req, null)
        if (!res.ok) return JOB_UNKNOWN
        return res.int("job-state") ?: 9
    }

    companion object { const val JOB_UNKNOWN = -2 }

    private fun send(body: ByteArray, document: File?): IppResponse {
        // Over the Wi-Fi the printer is on, even when Android prefers mobile data for the internet.
        val conn = Net.open(URL(httpUrl))
        try {
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = connectTimeoutMs
            conn.readTimeout = 120_000
            conn.setRequestProperty("Content-Type", "application/ipp")
            // A fresh connection each time: a kept-open one goes dead when the printer restarts.
            conn.setRequestProperty("Connection", "close")
            // A fixed length (not chunked) is accepted by the widest range of printers.
            conn.setFixedLengthStreamingMode(body.size.toLong() + (document?.length() ?: 0L))
            conn.outputStream.use { os ->
                os.write(body)
                document?.inputStream()?.use { it.copyTo(os, 64 * 1024) }
            }
            if (conn.responseCode != 200) throw IppException("Printer HTTP error ${conn.responseCode}")
            return conn.inputStream.use { IppResponse.parse(it) }
        } finally {
            conn.disconnect()
        }
    }
}

class IppException(message: String) : Exception(message)
