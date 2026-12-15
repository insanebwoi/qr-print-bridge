package com.qrprint.bridge

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.Socket
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

/**
 * Keeps the bridge working through Wi-Fi drops, router restarts and internet cuts:
 *  - When Wi-Fi or the internet comes back, every waiting loop is woken at once ([Wake.poke])
 *    instead of waiting out its timer.
 *  - Printer traffic is sent over the Wi-Fi the printer is on. When the shop Wi-Fi has no internet,
 *    Android sends everything over mobile data, and the printer can't be reached that way.
 */
object Net {
    private val localNets = ConcurrentHashMap<Network, LinkProperties>()
    @Volatile private var started = false

    fun init(ctx: Context) {
        if (started) return
        val cm = ctx.applicationContext.getSystemService(ConnectivityManager::class.java) ?: return
        started = true
        // Every Wi-Fi / Ethernet network, with or without internet (a printer's own Wi-Fi has none).
        val local = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        runCatching {
            cm.registerNetworkCallback(local, object : ConnectivityManager.NetworkCallback() {
                override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                    val isNew = localNets.put(network, lp) == null
                    if (isNew) BridgeStatus.log("Wi-Fi connected")
                    Wake.poke()
                }
                override fun onLost(network: Network) {
                    if (localNets.remove(network) != null) BridgeStatus.log("Wi-Fi lost — will carry on when it is back")
                    Wake.poke()
                }
            })
        }
        // The internet (whichever network gives it) came back or moved: retry the server now.
        if (Build.VERSION.SDK_INT >= 24) runCatching {
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) = Wake.poke()
            })
        }
    }

    private val ipv4 = Regex("""^\d{1,3}(\.\d{1,3}){3}$""")

    /** The Wi-Fi / Ethernet network whose address range contains [host], or null (then Android picks). */
    fun networkFor(host: String): Network? {
        if (!ipv4.matches(host)) return null
        val target = runCatching { InetAddress.getByName(host) }.getOrNull() as? Inet4Address ?: return null
        for ((net, lp) in localNets) for (la in lp.linkAddresses) {
            val mine = la.address as? Inet4Address ?: continue
            if (sameSubnet(mine, target, la.prefixLength)) return net
        }
        return null
    }

    fun sameSubnet(a: Inet4Address, b: Inet4Address, prefix: Int): Boolean {
        val bits = prefix.coerceIn(0, 32)
        if (bits == 0) return true
        val mask = (-1L shl (32 - bits)) and 0xFFFFFFFFL
        return (toLong(a) and mask) == (toLong(b) and mask)
    }

    private fun toLong(a: Inet4Address) = a.address.fold(0L) { acc, byte -> (acc shl 8) or (byte.toLong() and 0xFF) }

    /** Opens an HTTP connection to the printer over the right network. */
    fun open(url: URL): HttpURLConnection =
        ((networkFor(url.host)?.openConnection(url)) ?: url.openConnection()) as HttpURLConnection

    /** An unconnected socket on the network [host] is on. */
    fun socket(host: String): Socket = networkFor(host)?.socketFactory?.createSocket() ?: Socket()
}

/**
 * Lets the bridge's loops sleep, but wake early when the network changes
 * (so the bridge carries on within seconds of Wi-Fi or the internet coming back).
 */
object Wake {
    private val lock = Object()
    private var generation = 0L

    fun poke() = synchronized(lock) { generation++; lock.notifyAll() }

    /**
     * Sleeps up to [ms], or until the network changes (but at least ~2 s, so a flapping
     * connection can't make the loops spin). Returns false if the thread was told to stop.
     */
    fun sleep(ms: Long): Boolean = try {
        synchronized(lock) {
            val start = generation
            val begin = System.currentTimeMillis()
            val floor = minOf(ms, 2_000L)
            while (true) {
                val waited = System.currentTimeMillis() - begin
                if (waited >= ms || (generation != start && waited >= floor)) break
                val left = if (generation != start) floor - waited else ms - waited
                lock.wait(left.coerceAtLeast(1))
            }
        }
        true
    } catch (e: InterruptedException) {
        Thread.currentThread().interrupt()
        false
    }
}
