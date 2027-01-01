package com.raffaelefarinaro.ciaobot

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

class FluidTest {
    // Opt in on a disposable 64-bit emulator: downloads ~801 MB.
    @Test fun offlineRoundTrip() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("fluid") == "true")
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        suspend fun action(op: String) = withContext(Dispatchers.Main) { FluidModel.action(app, op) }
        if (!FluidModel.directory(app).isDirectory) {
            action("download")
            withTimeout(600000) {
                while (action("status").getString("state") == "downloading") delay(500)
            }
            assertTrue(FluidModel.selected(app))
        }
        assertTrue(TobyNative.available)
        val voice = TobyNative.load(TobyAssets.directory(app).path.toByteArray())
        val stream = TobyNative.start(voice, "The quick brown fox jumps over the lazy dog.".toByteArray())
        val samples = FloatArray(16000 * 12)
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
        FluidModel.use(app) {
            val words = FluidModel.decode(it, samples.copyOf(count + 8000))
            assertTrue(words, words.contains("brown fox", true))
        }
        assertEquals("android", action("android").getString("engine"))
        assertEquals("fluid", action("fluid").getString("engine"))
        // Requires microphone permission on the disposable test device.
        withTimeout(60000) {
            for (cancel in listOf(true, false)) {
                val session = FluidCapture(VoiceTake())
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
        action("remove")
        withTimeout(10000) {
            while (action("status").getString("state") == "removing") delay(100)
        }
        assertEquals("absent", action("status").getString("state"))
        assertFalse(FluidModel.selected(app))
        action("download")
        action("cancel")
        withTimeout(30000) {
            while (action("status").getString("state") == "downloading") delay(100)
        }
        assertEquals("absent", action("status").getString("state"))
        assertFalse(java.io.File(app.noBackupFilesDir, "fluid.partial").exists())
    }
}
