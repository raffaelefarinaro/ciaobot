package com.raffaelefarinaro.ciaobot

import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlin.system.measureTimeMillis
import kotlinx.coroutines.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Opt in on a disposable 64-bit emulator with `-e models fluid,nano`. Downloads up to ~1.3 GB. */
class SpeechModelTest {
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val models = InstrumentationRegistry.getArguments().getString("models").orEmpty()
        .split(",").mapNotNull { mapOf("fluid" to SpeechModels.fluid, "nano" to SpeechModels.nano)[it] }

    private suspend fun action(op: String) = withContext(Dispatchers.Main) { SpeechModels.action(app, op) }
    private fun op(model: SpeechModel, verb: String) = if (model === SpeechModels.nano) "$verb-nano" else verb
    private fun JSONObject.of(model: SpeechModel) = if (model === SpeechModels.nano) getJSONObject("nano") else this
    private suspend fun settle(model: SpeechModel): String = withTimeout(900000) {
        while (true) {
            val state = action("status").of(model).getString("state")
            if (state != "downloading" && state != "removing") return@withTimeout state
            delay(200)
        }
        error("unreachable")
    }
    private fun peakMb() = File("/proc/self/status").readLines().first { it.startsWith("VmHWM") }
        .filter(Char::isDigit).toInt() / 1024

    /** Speech from the bundled voice at 16 kHz, with a short pause on both sides. */
    private fun speech(text: String): FloatArray {
        assertTrue(TobyNative.available)
        val voice = TobyNative.load(TobyAssets.directory(app).path.toByteArray())
        val stream = TobyNative.start(voice, text.toByteArray())
        val samples = FloatArray(16000 * 35)
        var count = 4000
        try {
            val frame = FloatArray(1920)
            while (true) {
                val n = TobyNative.next(stream, frame)
                check(n >= 0)
                if (n == 0) break
                for (i in 0 until n) if (i % 3 != 2) samples[count++] = frame[i]
            }
        } finally {
            TobyNative.stop(stream)
            TobyNative.free(voice)
        }
        return samples.copyOf(count + 8000)
    }

    @Test fun offlineRoundTrip() = runBlocking {
        assumeTrue(models.isNotEmpty())
        val short = speech("The quick brown fox jumps over the lazy dog.")
        val long = speech(
            "The library opens early every morning. People read the newspaper near the window and drink coffee. " +
                "In the afternoon the children arrive after school and choose a story about the sea. " +
                "The garden behind the building is quiet in winter, but in spring the trees are full of birds. " +
                "On Saturday a small market sells bread, cheese and fresh vegetables. " +
                "At the end of the day, the last visitor closes the heavy wooden door."
        )
        for (model in models) {
            if (!model.directory(app).isDirectory) {
                action(op(model, "download"))
                assertEquals("installed", settle(model))
            }
            action(model.id)
            assertSame(model, SpeechModels.selected(app))
            transcribe(model, short, long)
            record(model)
        }
        if (models.size == 2) {
            // The last model stays selected while the first one is removed and its download cancelled.
            remove(models[0])
            assertSame(models[1], SpeechModels.selected(app))
            assertEquals(models[1].id, action("status").getString("engine"))
        } else {
            assertEquals("android", action("android").getString("engine"))
            assertEquals(models[0].id, action(models[0].id).getString("engine"))
        }
        remove(models.last())
        assertNull(SpeechModels.selected(app))
        assertEquals("android", action("status").getString("engine"))
    }

    private suspend fun transcribe(model: SpeechModel, short: FloatArray, long: FloatArray) {
        val before = peakMb()
        val start = System.nanoTime()
        model.use(app, requireNotNull(model.language("en", auto = false))) {
            Log.i("SpeechModelTest", "${model.id}: loaded in ${(System.nanoTime() - start) / 1000000} ms")
            for ((samples, words) in listOf(
                short to listOf("brown fox", "lazy dog"),
                long to listOf("library opens early", "story about the sea", "heavy wooden door")
            )) {
                var text = ""
                val time = measureTimeMillis { text = SpeechModel.decode(it, samples) }
                Log.i("SpeechModelTest", "${model.id}: ${samples.size / 16000f} s in $time ms, " +
                    "peak ${peakMb()} MB (before load $before MB): $text")
                for (phrase in words) assertTrue(text, text.contains(phrase, true))
            }
        }
    }

    // Requires microphone permission on the disposable test device.
    private suspend fun record(model: SpeechModel) = withTimeout(60000) {
        for (cancel in listOf(true, false)) {
            val session = SpeechModelCapture(model, "en", VoiceTake())
            val recording = CompletableDeferred<Unit>()
            val audio = CompletableDeferred<Unit>()
            val capture = async(Dispatchers.Default) {
                session.run(app, { recording.complete(Unit) }, { audio.complete(Unit) })
            }
            recording.await()
            audio.await()
            session.finish()
            if (cancel) capture.cancelAndJoin() else capture.await()
        }
    }

    private suspend fun remove(model: SpeechModel) {
        action(op(model, "remove"))
        assertEquals("absent", settle(model))
        action(op(model, "download"))
        action(op(model, "cancel"))
        assertEquals("absent", settle(model))
        assertFalse(model.partial(app).exists())
    }
}
