package com.qrprint.bridge

import android.content.Context

/** Everything the bridge needs to know, saved on the phone. */
class Settings(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("bridge", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString("serverUrl", "") ?: ""
        set(v) = prefs.edit().putString("serverUrl", v.trim().trimEnd('/')).apply()

    var printerId: String
        get() = prefs.getString("printerId", "") ?: ""
        set(v) = prefs.edit().putString("printerId", v.trim()).apply()

    var bridgeKey: String
        get() = prefs.getString("bridgeKey", "") ?: ""
        set(v) = prefs.edit().putString("bridgeKey", v.trim()).apply()

    var printerHost: String
        get() = prefs.getString("printerHost", "") ?: ""
        set(v) = prefs.edit().putString("printerHost", v.trim()).apply()

    var printerPort: Int
        get() = prefs.getInt("printerPort", 631)
        set(v) = prefs.edit().putInt("printerPort", v).apply()

    var printerPath: String
        get() = prefs.getString("printerPath", "ipp/print") ?: "ipp/print"
        set(v) = prefs.edit().putString("printerPath", v.trim().trimStart('/').ifBlank { "ipp/print" }).apply()

    /** Who the printer is (not where): used to find it again if its IP address changes. */
    var printerName: String
        get() = prefs.getString("printerName", "") ?: ""
        set(v) = prefs.edit().putString("printerName", v.trim()).apply()

    var printerUuid: String
        get() = prefs.getString("printerUuid", "") ?: ""
        set(v) = prefs.edit().putString("printerUuid", v.trim()).apply()

    /** True once the owner pressed Start; the service then also comes back after a reboot. */
    var running: Boolean
        get() = prefs.getBoolean("running", false)
        set(v) = prefs.edit().putBoolean("running", v).apply()

    /** Forward UPI "money received" notifications to the server (direct UPI payments). */
    var upiListener: Boolean
        get() = prefs.getBoolean("upiListener", false)
        set(v) = prefs.edit().putBoolean("upiListener", v).apply()

    /** UPI apps whose notifications are read, comma separated. */
    var upiPackages: String
        get() = prefs.getString("upiPackages", DEFAULT_UPI_PACKAGES) ?: DEFAULT_UPI_PACKAGES
        set(v) = prefs.edit().putString("upiPackages", v.ifBlank { DEFAULT_UPI_PACKAGES }).apply()

    val upiPackageList: Set<String>
        get() = upiPackages.split(',', '\n', ' ').map { it.trim() }.filter { it.isNotEmpty() }.toSet()

    /** Floating bubble and pop-up card over other apps (needs "Display over other apps"). */
    var floatingPopup: Boolean
        get() = prefs.getBoolean("floatingPopup", true)
        set(v) = prefs.edit().putBoolean("floatingPopup", v).apply()

    /** The new-order bell keeps ringing until Received / Not received is tapped. */
    var ringUntilAnswered: Boolean
        get() = prefs.getBoolean("ringUntilAnswered", true)
        set(v) = prefs.edit().putBoolean("ringUntilAnswered", v).apply()

    /** Full-screen "incoming order" screen when the phone is locked. */
    var fullScreenAlerts: Boolean
        get() = prefs.getBoolean("fullScreenAlerts", true)
        set(v) = prefs.edit().putBoolean("fullScreenAlerts", v).apply()

    var bubbleX: Int
        get() = prefs.getInt("bubbleX", -1)
        set(v) = prefs.edit().putInt("bubbleX", v).apply()
    var bubbleY: Int
        get() = prefs.getInt("bubbleY", -1)
        set(v) = prefs.edit().putInt("bubbleY", v).apply()

    /** Job results (done / failed) that could not reach the server while the phone was offline. */
    data class PendingReport(val id: String, val state: String, val message: String)

    @Synchronized fun pendingReports(): List<PendingReport> = runCatching {
        val a = org.json.JSONArray(prefs.getString("pendingReports", "[]"))
        (0 until a.length()).map { a.getJSONObject(it).let { o -> PendingReport(o.getString("id"), o.getString("state"), o.optString("message")) } }
    }.getOrDefault(emptyList())

    @Synchronized fun addPendingReport(id: String, state: String, message: String) =
        savePending(pendingReports().filter { it.id != id } + PendingReport(id, state, message))

    @Synchronized fun removePendingReport(id: String) = savePending(pendingReports().filter { it.id != id })

    private fun savePending(list: List<PendingReport>) {
        val a = org.json.JSONArray()
        list.takeLast(50).forEach { a.put(org.json.JSONObject().put("id", it.id).put("state", it.state).put("message", it.message)) }
        prefs.edit().putString("pendingReports", a.toString()).commit()
    }

    val hasPrinter get() = printerHost.isNotBlank()
    val hasServer get() = serverUrl.isNotBlank() && printerId.isNotBlank() && bridgeKey.isNotBlank()

    fun ippClient() = IppClient(printerHost, printerPort, printerPath)

    companion object {
        const val DEFAULT_UPI_PACKAGES =
            "com.google.android.apps.nbu.paisa.user, com.google.android.apps.nbu.paisa.merchant, " +
                "com.phonepe.app, com.phonepe.app.business, net.one97.paytm, com.paytm.business, in.org.npci.upiapp, " +
                "com.naviapp"
    }
}
