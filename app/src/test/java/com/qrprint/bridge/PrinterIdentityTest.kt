package com.qrprint.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PrinterIdentityTest {
    private val ours = SeenPrinter("192.168.43.87", 631, "ipp/print", "EPSON L3150 Series", "urn:uuid:cfe92100-67c4-11d4-a45f-f8d0273c2e7a")
    private val other = SeenPrinter("192.168.43.90", 631, "ipp/print", "EPSON L3150 Series", "urn:uuid:11111111-2222-3333-4444-555555555555")

    @Test fun samePrinterFoundByIdAtNewAddress() {
        assertEquals(ours, PrinterIdentity.pick(listOf(other, ours), "cfe92100-67c4-11d4-a45f-f8d0273c2e7a", "EPSON L3150 Series"))
    }

    @Test fun neverSwitchesToADifferentPrinterOfTheSameModel() {
        assertNull(PrinterIdentity.pick(listOf(other), "urn:uuid:cfe92100-67c4-11d4-a45f-f8d0273c2e7a", "EPSON L3150 Series"))
    }

    @Test fun byNameOnlyWhenItIsTheOnlyOne() {
        val noId = ours.copy(uuid = "")
        assertEquals(noId, PrinterIdentity.pick(listOf(noId), "", "epson  l3150 series"))
        assertNull(PrinterIdentity.pick(listOf(ours, other), "", "EPSON L3150 Series"))
    }

    @Test fun oldSetupWithNothingSavedTakesTheOnlyPrinter() {
        assertEquals(ours, PrinterIdentity.pick(listOf(ours), "", ""))
        assertNull(PrinterIdentity.pick(listOf(ours, other), "", ""))
    }
}
