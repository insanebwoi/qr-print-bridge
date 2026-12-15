package com.qrprint.bridge

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.Inet4Address
import java.net.InetAddress

class NetTest {
    private fun ip(s: String) = InetAddress.getByName(s) as Inet4Address

    @Test fun sameSubnet() {
        assertTrue(Net.sameSubnet(ip("192.168.1.20"), ip("192.168.1.254"), 24))
        assertFalse(Net.sameSubnet(ip("192.168.1.20"), ip("192.168.2.20"), 24))
        assertTrue(Net.sameSubnet(ip("10.0.5.1"), ip("10.0.200.9"), 16))
        assertFalse(Net.sameSubnet(ip("10.0.5.1"), ip("10.1.0.9"), 16))
        assertTrue(Net.sameSubnet(ip("172.20.10.2"), ip("172.20.10.14"), 28)) // iPhone hotspot
        assertFalse(Net.sameSubnet(ip("172.20.10.2"), ip("172.20.10.17"), 28))
    }

    @Test fun wakeEndsSleepEarly() {
        val t0 = System.currentTimeMillis()
        Thread { Thread.sleep(100); Wake.poke() }.start()
        assertTrue(Wake.sleep(10_000))
        val took = System.currentTimeMillis() - t0
        assertTrue("woke after $took ms", took in 1_900..4_000) // early, but not before the 2 s floor
    }

    @Test fun wakeSleepsFullTimeWithoutPoke() {
        val t0 = System.currentTimeMillis()
        assertTrue(Wake.sleep(300))
        assertTrue(System.currentTimeMillis() - t0 >= 290)
    }

    @Test fun interruptedSleepSaysStop() {
        Thread.currentThread().interrupt()
        assertFalse(Wake.sleep(5_000))
        assertTrue(Thread.interrupted()) // flag kept for the caller; cleared here
    }
}
