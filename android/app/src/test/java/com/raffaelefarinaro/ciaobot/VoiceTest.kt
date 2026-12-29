package com.raffaelefarinaro.ciaobot

import java.util.Locale
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceTest {
    @Test fun requiresBothThePairedMainFrameAndCurrentPage() {
        val origin = "https://chat.example"
        val page = "$origin/chat/12?mode=voice"
        assertTrue(allowsVoice(origin, true, "$origin:443", page))
        assertFalse(allowsVoice(origin, false, origin, page))
        assertFalse(allowsVoice(origin, true, origin, null))
        for (other in listOf("null", "https://chat.example.evil", "https://user@chat.example",
            "$origin:9443", "http://chat.example", "file:///chat", "https://chat.example@evil.test")) {
            assertFalse(other, allowsVoice(origin, true, other, page))
            assertFalse(other, allowsVoice(origin, true, origin, other))
        }
    }

    @Test fun acceptsOnlyExplicitPwaCaptureModes() {
        fun request() = JSONObject("""{"op":"listen","id":"voice-1-2","language":"auto"}""")
        assertTrue(validListen(request().put("continuous", true)))
        assertTrue(validListen(request().put("manual", true)))
        assertFalse(validListen(request()))
        assertFalse(validListen(request().put("manual", true).put("continuous", true)))
        assertFalse(validListen(request().put("manual", "true")))
        assertFalse(validListen(request().put("continuous", true).put("background", true)))
        assertFalse(validListen(request().put("manual", true).put("language", 123)))
    }

    @Test fun speechPausesNeverSubmitOrLosePreviousWords() {
        val take = VoiceTake()
        assertNull(take.segment("  first sentence "))
        assertNull(take.segment(null))
        assertNull(take.segment("second"))
        take.finishing = true
        assertEquals("first sentence second last", take.segment("last"))
        val empty = VoiceTake()
        empty.finishing = true
        assertEquals("", empty.segment(null))
    }

    @Test fun networkAndUninstalledVoicesNeverWinEvenForExactLocale() {
        assertEquals(0, offlineRank(Locale.US, Locale.US, true, false))
        assertEquals(0, offlineRank(Locale.US, Locale.US, false, true))
        assertEquals(0, offlineRank(Locale.US, Locale.ITALY, false, false))
        assertEquals(1, offlineRank(Locale.US, Locale.UK, false, false))
        assertEquals(2, offlineRank(Locale.US, Locale.US, false, false))
    }
}
