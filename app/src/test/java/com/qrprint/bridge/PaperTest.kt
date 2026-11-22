package com.qrprint.bridge

import org.junit.Assert.assertEquals
import org.junit.Test

class PaperTest {
    @Test fun readsPaperSizes() {
        assertEquals(297.0, Paper.fromMedia("iso_a3_297x420mm").widthMm, 0.01)
        assertEquals(420.0, Paper.fromMedia("iso_a3_297x420mm").heightMm, 0.01)
        assertEquals(215.9, Paper.fromMedia("na_letter_8.5x11in").widthMm, 0.01)
        assertEquals("A3", Paper.fromMedia("iso_a3_297x420mm").label)
        assertEquals(Paper.A4, Paper.fromMedia("nonsense"))
        assertEquals(Paper.A4, Paper.fromMedia(null))
        val (w, h) = Paper.A4.pixels(300)
        assertEquals(2480, w); assertEquals(3508, h)
    }
}
