package com.qrprint.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SetupQrTest {
    @Test fun readsTheAdminSetupCode() {
        val c = SetupCode.parse("qrprintbridge://setup?v=1&server=https%3A%2F%2Fqr-print-bridge.vercel.app&id=printer-1-bdba&key=ZqtTNEiC_osBnfi8gehNcN8oeRZdXyLY")
        assertEquals(SetupCode("https://qr-print-bridge.vercel.app", "printer-1-bdba", "ZqtTNEiC_osBnfi8gehNcN8oeRZdXyLY"), c)
    }

    @Test fun rejectsOtherCodes() {
        assertNull(SetupCode.parse("https://qr-print-bridge.vercel.app/p/printer-1-bdba")) // a customer QR
        assertNull(SetupCode.parse("upi://pay?pa=shop@okaxis"))
        assertNull(SetupCode.parse("qrprintbridge://setup?server=ftp%3A%2F%2Fx&id=a&key=0123456789abcdef"))
        assertNull(SetupCode.parse("qrprintbridge://setup?server=https%3A%2F%2Fx&id=a&key=short"))
        assertNull(SetupCode.parse(null))
    }
}
