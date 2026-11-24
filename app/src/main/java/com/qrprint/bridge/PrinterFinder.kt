package com.qrprint.bridge

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.Looper

data class FoundPrinter(val name: String, val host: String, val port: Int, val path: String, val uuid: String = "")

/**
 * Finds IPP printers on the same Wi-Fi the way Mopria does: they announce
 * themselves as "_ipp._tcp" services (mDNS / Bonjour).
 */
class PrinterFinder(private val context: Context) {
    private val nsd = context.getSystemService(Context.NSD_SERVICE) as NsdManager
    private val main = Handler(Looper.getMainLooper())

    fun find(timeoutMs: Long = 8_000, onDone: (List<FoundPrinter>) -> Unit) {
        val found = linkedMapOf<String, FoundPrinter>()
        val pending = ArrayDeque<NsdServiceInfo>()
        var resolving = false
        var finished = false

        // Some phones drop multicast packets unless an app holds this lock.
        val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        val lock = wifi.createMulticastLock("printer-search").apply { setReferenceCounted(false); acquire() }

        fun resolveNext() {
            if (resolving || finished) return
            val info = pending.removeFirstOrNull() ?: return
            resolving = true
            @Suppress("DEPRECATION")
            nsd.resolveService(info, object : NsdManager.ResolveListener {
                override fun onResolveFailed(s: NsdServiceInfo, error: Int) {
                    main.post { resolving = false; resolveNext() }
                }

                override fun onServiceResolved(s: NsdServiceInfo) {
                    @Suppress("DEPRECATION")
                    val host = s.host?.hostAddress
                    val path = s.attributes["rp"]?.toString(Charsets.UTF_8)?.ifBlank { null } ?: "ipp/print"
                    main.post {
                        val uuid = s.attributes["UUID"]?.toString(Charsets.UTF_8) ?: ""
                        if (host != null) found[s.serviceName] = FoundPrinter(s.serviceName, host, s.port, path, uuid)
                        resolving = false
                        resolveNext()
                    }
                }
            })
        }

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) {}
            override fun onDiscoveryStopped(type: String) {}
            override fun onStartDiscoveryFailed(type: String, error: Int) {}
            override fun onStopDiscoveryFailed(type: String, error: Int) {}
            override fun onServiceLost(info: NsdServiceInfo) {}
            override fun onServiceFound(info: NsdServiceInfo) {
                main.post { pending.addLast(info); resolveNext() }
            }
        }

        nsd.discoverServices("_ipp._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
        main.postDelayed({
            finished = true
            runCatching { nsd.stopServiceDiscovery(listener) }
            lock.release()
            onDone(found.values.toList())
        }, timeoutMs)
    }
}
