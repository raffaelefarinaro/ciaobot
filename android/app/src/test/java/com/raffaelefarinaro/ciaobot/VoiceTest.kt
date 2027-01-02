package com.raffaelefarinaro.ciaobot

import java.util.Locale
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceTest {
    @Test fun fluidDetectsTheLanguageAndLeavesUnsupportedOnesToAndroid() {
        assertEquals("auto", SpeechModels.fluid.language("tr", auto = true))
        assertEquals("it", SpeechModels.fluid.language("it", auto = false))
        assertNull(SpeechModels.fluid.language("tr", auto = false))
    }

    @Test fun nanoUsesThePhoneLanguageAndLeavesUnsupportedOnesToAndroid() {
        val nano = SpeechModels.nano
        assertEquals("it", nano.language("it", auto = true))
        assertNull(nano.language("tr", auto = true))
        assertEquals("ja", nano.language("ja", auto = false))
        assertNull(nano.language("tr", auto = false))
    }

    @Test fun silenceAroundAShortWordIsRemovedForTheSecondTry() {
        fun tone(count: Int, level: Float) = FloatArray(count) { if (it % 2 == 0) level else -level }
        val word = tone(4800, 0.05f)
        val speech = SpeechModel.withoutSilence(tone(16000, 0.002f) + word + tone(43200, 0.002f))!!
        assertEquals(8000 + 4800 + 8000, speech.size)
        assertArrayEquals(word, speech.copyOfRange(8000, 12800), 0f)
        assertNull(SpeechModel.withoutSilence(tone(6400, 0.002f) + word + tone(9600, 0.002f)))
        assertNull(SpeechModel.withoutSilence(tone(48000, 0.002f)))
        assertNull(SpeechModel.withoutSilence(FloatArray(32000)))
        assertNull(SpeechModel.withoutSilence(FloatArray(0)))
    }

    @Test fun quietFollowsTheVoiceLevel() {
        assertEquals(20, quietBelow(0))
        assertEquals(40, quietBelow(400))
        assertEquals(500, quietBelow(32768))
    }

    @Test fun bundledNanoGraphsMatchTheirPins() {
        val bundled = SpeechModels.nano.files.filter { it.bundled }
        assertEquals(listOf("encoder.onnx", "decoder.onnx"), bundled.map { it.name })
        for (file in bundled) java.io.File("src/main/assets/nano", file.name).inputStream().use { file.verify(it) }
    }

    @Test fun updatesKeepAnInstalledFluidModel() {
        assertEquals("fluid", SpeechModels.fluid.id)
        assertEquals("fluid-fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581", SpeechModels.fluid.folder)
    }

    @Test fun modelFilesCheckSizeAndDigestBeforeInstallation() {
        val file = ModelFile("sample", 3, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        file.verify("abc".byteInputStream())
        for (invalid in listOf("ab", "abd", "abcd")) {
            org.junit.Assert.assertThrows(IllegalStateException::class.java) {
                file.verify(invalid.byteInputStream())
            }
        }
    }

    @Test fun prefersTheRequestedPackAndNeverSwitchesLanguages() {
        assertEquals(Locale.UK, speechPack(Locale.UK, listOf("en-US", "en_GB"), auto = true))
        assertEquals(Locale.US, speechPack(Locale.UK, listOf("en-US"), auto = true))
        assertNull(speechPack(Locale.UK, listOf("en-US"), auto = false))
        assertNull(speechPack(Locale.ITALY, listOf("en-GB"), auto = true))
        assertNull(speechPack(Locale.ITALY, emptyList(), auto = false))
    }

    @Test fun missingPacksAreDistinctFromPermissionAndUnsupportedLanguageErrors() {
        assertTrue(recognitionError(android.speech.SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE, Locale.ITALY)
            .contains("it-IT"))
        assertTrue(recognitionError(android.speech.SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, Locale.US)
            .contains("Settings → Voice"))
        assertTrue(recognitionError(android.speech.SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS, Locale.US)
            .contains("microphone"))
    }

    @Test fun autoDetectsSpeechOnDeviceAndKeepsPhoneLocaleForAmbiguousText() {
        assertEquals("en", SpeechLanguage.detect("The library opens early every morning.", Locale.ITALY).language)
        assertEquals("it", SpeechLanguage.detect("La biblioteca è aperta tutte le mattine.", Locale.US).language)
        assertEquals(Locale.UK, SpeechLanguage.detect("OK", Locale.UK))
    }

    @Test fun usesBundledTobyOnlyForEnglishWithoutASystemVoiceOverride() {
        assertTrue(useToby(Locale.US, "phonon"))
        assertTrue(useToby(Locale.UK, null))
        assertFalse(useToby(Locale.ITALIAN, "phonon"))
        assertFalse(useToby(Locale.US, "android"))
        assertFalse(useToby(Locale.US, "apple"))
    }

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

    @Test fun errorsCarryOnlyPhrasesAlreadyRecognized() {
        val take = VoiceTake()
        assertFalse(voiceEvent("a", "error", "Stopped", take = take).has("words"))
        take.segment("first sentence")
        take.segment("second")
        val event = voiceEvent("a", "error", "Stopped", take = take)
        assertEquals("Stopped", event.getString("text"))
        assertEquals("first sentence second", event.getString("words"))
        assertFalse(voiceEvent("a", "recording", "", take = take).has("words"))
    }

    @Test fun busyRecognizerRetriesOnlyBetweenPhrasesAndAtMostThreeTimes() {
        val busy = android.speech.SpeechRecognizer.ERROR_RECOGNIZER_BUSY
        val take = VoiceTake()
        assertFalse(take.retries(busy))
        take.segment("first")
        assertFalse(take.retries(android.speech.SpeechRecognizer.ERROR_CLIENT))
        repeat(3) { assertTrue(take.retries(busy)) }
        assertFalse(take.retries(busy))
        take.segment(null)
        assertTrue(take.retries(busy))
        take.finishing = true
        assertFalse(take.retries(busy))
        assertEquals("first", take.text)
    }

    @Test fun networkAndUninstalledVoicesNeverWinEvenForExactLocale() {
        assertEquals(0, offlineRank(Locale.US, Locale.US, true, false))
        assertEquals(0, offlineRank(Locale.US, Locale.US, false, true))
        assertEquals(0, offlineRank(Locale.US, Locale.ITALY, false, false))
        assertEquals(1, offlineRank(Locale.US, Locale.UK, false, false))
        assertEquals(2, offlineRank(Locale.US, Locale.US, false, false))
    }
}
