package com.qrprint.bridge

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/** A paid job the server wants printed. The file is already a print-ready PDF. */
data class ServerJob(val id: String, val fileUrl: String, val copies: Int, val color: Boolean, val name: String, val paper: Paper = Paper.A4)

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

object BuildConfigVersion { const val NAME = "0.4.0" }

class ServerException(message: String) : Exception(message)
