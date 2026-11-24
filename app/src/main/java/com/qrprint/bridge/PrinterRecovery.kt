package com.qrprint.bridge

import android.content.Context
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** A printer seen on the network, with who it says it is. */
data class SeenPrinter(val host: String, val port: Int, val path: String, val name: String, val uuid: String)

/** Decides whether a printer on the network is the one this phone was set up with. */
object PrinterIdentity {
    fun normUuid(u: String) = u.trim().lowercase().removePrefix("urn:uuid:")
    private fun normName(n: String) = n.trim().lowercase().replace(Regex("\\s+"), " ")

    /**
     * The printer's unique ID is trusted first; its model name only if no ID was saved.
     * With nothing saved (set up by an older app version), a single printer on the network is taken.
     */
    fun pick(seen: List<SeenPrinter>, uuid: String, name: String): SeenPrinter? {
        if (uuid.isNotBlank()) return seen.firstOrNull { it.uuid.isNotBlank() && normUuid(it.uuid) == normUuid(uuid) }
        if (name.isNotBlank()) return seen.filter { normName(it.name) == normName(name) }.singleOrNull()
        return seen.distinctBy { it.host }.singleOrNull()
    }
}

/**
 * Finds the printer again after its IP address changed (power cut, router or hotspot restart).
 * 1. Asks the Wi-Fi who announces a printer (mDNS, like "Find printer").
 * 2. If that finds nothing, knocks on port 631 of every address on the phone's networks
 *    (phone hotspots often block mDNS).
 * Every candidate is asked who it is over IPP, and only the same printer is accepted.
 */
class PrinterRecovery(private val context: Context, private val settings: Settings) {

    /** Returns the printer's new address, or null if it isn't on the network. Blocking: call off the main thread. */
    fun find(): SeenPrinter? {
        val oldHost = settings.printerHost
        val fromMdns = mdns().filter { it.host != oldHost }
        verifyAll(fromMdns.map { Triple(it.host, it.port, it.path) })?.let { return it }
        val hosts = subnetHosts(oldHost).filter { it != oldHost }
        val open = openIppPorts(hosts)
        return verifyAll(open.map { Triple(it, 631, settings.printerPath) })
    }

    private fun mdns(): List<FoundPrinter> {
        val latch = CountDownLatch(1)
        var result: List<FoundPrinter> = emptyList()
        PrinterFinder(context).find(6_000) { result = it; latch.countDown() }
        latch.await(12, TimeUnit.SECONDS)
        return result
    }

    private fun verifyAll(candidates: List<Triple<String, Int, String>>): SeenPrinter? {
        val seen = candidates.distinct().mapNotNull { (host, port, path) ->
            runCatching {
                val info = IppClient(host, port, path, connectTimeoutMs = 2_000).getPrinterInfo()
                SeenPrinter(host, port, path, info.name, info.uuid)
            }.getOrNull()
        }
        return PrinterIdentity.pick(seen, settings.printerUuid, settings.printerName)
    }

    /** Every address in the /24 networks this phone is on (Wi-Fi and hotspot), plus the printer's old one. */
    private fun subnetHosts(oldHost: String): List<String> {
        val prefixes = linkedSetOf<String>()
        oldHost.split('.').takeIf { it.size == 4 }?.let { prefixes += it.take(3).joinToString(".") }
        val mine = mutableSetOf<String>()
        runCatching {
            for (nif in NetworkInterface.getNetworkInterfaces()) {
                if (!nif.isUp || nif.isLoopback) continue
                if (nif.name.startsWith("rmnet") || nif.name.startsWith("ccmni")) continue // mobile data
                for (a in nif.inetAddresses) if (a is Inet4Address && a.isSiteLocalAddress) {
                    val ip = a.hostAddress ?: continue
                    mine += ip
                    prefixes += ip.substringBeforeLast('.')
                }
            }
        }
        return prefixes.flatMap { p -> (1..254).map { "$p.$it" } }.filter { it !in mine }
    }

    private fun openIppPorts(hosts: List<String>): List<String> {
        if (hosts.isEmpty()) return emptyList()
        val pool = Executors.newFixedThreadPool(48)
        try {
            val futures = hosts.map { h ->
                pool.submit<String?> {
                    runCatching { Socket().use { it.connect(InetSocketAddress(h, 631), 400); h } }.getOrNull()
                }
            }
            return futures.mapNotNull { runCatching { it.get(5, TimeUnit.SECONDS) }.getOrNull() }
        } finally {
            pool.shutdownNow()
        }
    }
}
