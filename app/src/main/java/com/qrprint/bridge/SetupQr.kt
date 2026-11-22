package com.qrprint.bridge

import java.net.URI
import java.net.URLDecoder

/**
 * The setup QR shown in admin (after "Add printer" or "Phone setup QR"):
 *   qrprintbridge://setup?v=1&server=https://…&id=printer-1-ab12&key=…
 * Scanning it fills in the server fields, so nothing has to be typed.
 */
data class SetupCode(val server: String, val printerId: String, val key: String) {
    companion object {
        /** Returns null if the text is not a valid setup code. */
        fun parse(text: String?): SetupCode? {
            val raw = text?.trim() ?: return null
            if (!raw.startsWith("qrprintbridge://setup", ignoreCase = true)) return null
            val query = runCatching { URI(raw).rawQuery }.getOrNull() ?: return null
            val params = query.split('&').mapNotNull { part ->
                val i = part.indexOf('=')
                if (i <= 0) null
                else part.substring(0, i) to runCatching { URLDecoder.decode(part.substring(i + 1), "UTF-8") }.getOrDefault("")
            }.toMap()
            val server = params["server"]?.trim()?.trimEnd('/') ?: return null
            val id = params["id"]?.trim() ?: return null
            val key = params["key"]?.trim() ?: return null
            if (!(server.startsWith("https://") || server.startsWith("http://"))) return null
            if (id.isEmpty() || key.length < 16 || id.length > 100 || key.length > 200) return null
            return SetupCode(server, id, key)
        }
    }
}
