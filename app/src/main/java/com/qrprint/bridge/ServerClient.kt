package com.qrprint.bridge

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/** A paid job the server wants printed. The file is already a print-ready PDF. */
/** One order as the bridge app lists it (All prints screen, payment alerts). */
data class OrderRow(
    val id: String, val state: String, val amount: Int, val amountText: String, val ref: String,
    val payMethod: String, val sheets: Int, val copies: Int, val color: Boolean, val mode: String,
    val fileNames: String, val message: String, val createdAt: Long, val payExpires: Long,
) {
    val waitingForPayment get() = state == "awaiting_payment" && payMethod == "upi"
    val summary get() = buildString {
        append(when (mode) { "small" -> "Small print · "; "idcard" -> "ID card · "; "photo" -> "Photos · "; else -> "" })
        append("$sheets sheet${if (sheets == 1) "" else "s"} × $copies · ${if (color) "Colour" else "B&W"}")
    }

    companion object {
        fun from(j: JSONObject) = OrderRow(
            id = j.getString("id"), state = j.optString("state"), amount = j.optInt("amount"),
            amountText = j.optString("amountText"), ref = j.optString("ref"), payMethod = j.optString("payMethod"),
            sheets = j.optInt("sheets"), copies = j.optInt("copies", 1), color = j.optBoolean("color"),
            mode = j.optString("mode", "document"), fileNames = j.optString("fileNames"), message = j.optString("message"),
            createdAt = j.optLong("createdAt"), payExpires = j.optLong("payExpires"),
        )
    }
}

data class ServerJob(val id: String, val fileUrl: String, val copies: Int, val color: Boolean, val name: String, val paper: Paper = Paper.A4, val order: OrderRow? = null)

/**
 * Talks to your web app's server. The bridge only ever makes outgoing requests,
 * so it works behind any home or shop router without opening ports.
 *
 * Endpoints (see API.md):
 *   GET  /api/bridge/next?wait=25        -> 200 job JSON, or 204 when nothing is waiting
 *   GET  <job.fileUrl>                   -> the PDF
 *   POST /api/bridge/jobs/<id>/status    <- {state, message}
 *   POST /api/bridge/heartbeat           <- printer status
 */
class ServerClient(private val settings: Settings) {

    private fun open(pathOrUrl: String, method: String, readTimeoutMs: Int): HttpURLConnection {
        val url = if (pathOrUrl.startsWith("http")) pathOrUrl else settings.serverUrl + pathOrUrl
        return (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15_000
            readTimeout = readTimeoutMs
            setRequestProperty("Authorization", "Bearer ${settings.bridgeKey}")
            setRequestProperty("X-Printer-Id", settings.printerId)
            setRequestProperty("Accept", "application/json")
        }
    }

    private fun postJson(path: String, body: JSONObject) {
        val conn = open(path, "POST", 20_000)
        try {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = conn.responseCode
            if (code !in 200..299) throw ServerException("Server said $code for $path")
        } finally {
            conn.disconnect()
        }
    }

    private fun getJson(path: String): JSONObject {
        val conn = open(path, "GET", 20_000)
        try {
            val code = conn.responseCode
            if (code == 401 || code == 403) throw ServerException("Server refused the printer ID or key ($code)")
            if (code !in 200..299) throw ServerException("Server said $code for $path")
            return JSONObject(conn.inputStream.bufferedReader().readText())
        } finally {
            conn.disconnect()
        }
    }

    private fun rows(o: JSONObject, key: String): List<OrderRow> {
        val a = o.optJSONArray(key) ?: return emptyList()
        return (0 until a.length()).map { OrderRow.from(a.getJSONObject(it)) }
    }

    /** Customers on the "Pay by UPI" screen right now. */
    fun pendingPayments(): List<OrderRow> = rows(getJson("/api/bridge/pending"), "pending")

    /** This printer's recent orders, newest first, and whether admin allows confirming payments in the app. */
    fun orders(limit: Int = 80): Pair<List<OrderRow>, Boolean> {
        val o = getJson("/api/bridge/orders?limit=$limit")
        return rows(o, "orders") to o.optBoolean("manualConfirm", true)
    }

    /** "Payment received" (true) or "Not received" (false). Returns the server's message. */
    fun answerPayment(jobId: String, received: Boolean): String {
        val path = "/api/bridge/jobs/${java.net.URLEncoder.encode(jobId, "UTF-8")}/${if (received) "confirm" else "reject"}-payment"
        val conn = open(path, "POST", 20_000)
        try {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write("{}".toByteArray()) }
            val code = conn.responseCode
            val body = runCatching { (if (code < 400) conn.inputStream else conn.errorStream).bufferedReader().readText() }.getOrDefault("")
            val json = runCatching { JSONObject(body) }.getOrNull()
            if (code == 409) return json?.optString("error") ?: "Order already handled"
            if (code !in 200..299) throw ServerException("Server said $code")
            return if (received) "Payment confirmed — printing" else "Marked as not received"
        } finally {
            conn.disconnect()
        }
    }

    /** Waits up to ~25 s on the server for the next paid job (long polling). */
    fun nextJob(): ServerJob? {
        val conn = open("/api/bridge/next?wait=25", "GET", 40_000)
        try {
            return when (val code = conn.responseCode) {
                204 -> null
                200 -> {
                    val j = JSONObject(conn.inputStream.bufferedReader().readText())
                    ServerJob(
                        id = j.getString("id"),
                        fileUrl = j.getString("fileUrl"),
                        copies = j.optInt("copies", 1).coerceIn(1, 99),
                        color = j.optBoolean("color", false),
                        name = j.optString("name", "Job ${j.getString("id")}"),
                        paper = Paper.fromMedia(j.optString("media", Paper.A4.media)),
                        order = j.optJSONObject("order")?.let { runCatching { OrderRow.from(it) }.getOrNull() },
                    )
                }
                401, 403 -> throw ServerException("Server refused the printer ID or key ($code)")
                else -> throw ServerException("Server said $code")
            }
        } finally {
            conn.disconnect()
        }
    }

    fun download(job: ServerJob, into: File) {
        val conn = open(job.fileUrl, "GET", 60_000)
        try {
            if (conn.responseCode != 200) throw ServerException("File download failed (${conn.responseCode})")
            conn.inputStream.use { input -> into.outputStream().use { input.copyTo(it) } }
        } finally {
            conn.disconnect()
        }
    }

    /** The test page: this printer's QR poster as a PDF, made by the server. */
    fun downloadTestPage(into: File) {
        val conn = open("/api/bridge/test-page.pdf", "GET", 30_000)
        try {
            if (conn.responseCode != 200) throw ServerException("Test page download failed (${conn.responseCode})")
            conn.inputStream.use { input -> into.outputStream().use { input.copyTo(it) } }
        } finally {
            conn.disconnect()
        }
    }

    /** state: printing | done | failed */
    fun reportJob(jobId: String, state: String, message: String = "") =
        postJson("/api/bridge/jobs/$jobId/status", JSONObject().put("state", state).put("message", message))

    /** Sends one UPI app notification; returns the server's verdict, e.g. "matched by exact amount". */
    fun forwardUpi(pkg: String, title: String, text: String, bigText: String, subText: String, key: String, postTime: Long): String {
        val body = JSONObject()
            .put("package", pkg).put("title", title).put("text", text)
            .put("bigText", bigText).put("subText", subText)
            .put("key", key).put("postTime", postTime)
        val conn = open("/api/bridge/upi-notification", "POST", 20_000)
        try {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = conn.responseCode
            if (code == 401 || code == 403) throw ServerException("Server refused the printer ID or key ($code)")
            if (code !in 200..299) throw ServerException("Server said $code")
            return JSONObject(conn.inputStream.bufferedReader().readText()).optString("result", "ok")
        } finally {
            conn.disconnect()
        }
    }

    fun heartbeat(info: PrinterInfo?, error: String?) {
        val body = JSONObject()
            .put("appVersion", BuildConfigVersion.NAME)
            .put("printerReachable", info != null)
            .put("ready", info?.ready ?: false)
        if (info != null) {
            body.put("printer", info.name)
                .put("state", info.state)
                .put("reasons", JSONArray(info.reasons))
                .put("formats", JSONArray(info.formats))
                .put("stateMessage", info.stateMessage)
                .put("media", JSONArray(info.media.take(40)))
                .put("markers", JSONArray(info.markers.map {
                    JSONObject().put("name", it.name).put("color", it.color).put("type", it.type)
                        .put("level", it.level).put("low", it.low)
                }))
        }
        if (error != null) body.put("error", error)
        postJson("/api/bridge/heartbeat", body)
    }
}

object BuildConfigVersion { const val NAME = "0.7.0" }

class ServerException(message: String) : Exception(message)
