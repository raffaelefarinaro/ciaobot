package com.raffaelefarinaro.ciaobot

import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewCompat
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TobyTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun readAloudThroughPairedWebView() {
        val origin = "https://speech.invalid"
        val events = LinkedBlockingQueue<String>()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var view: WebView
            lateinit var voice: Voice
            scenario.onActivity { activity ->
                view = WebView(activity)
                activity.addContentView(view, ViewGroup.LayoutParams(300, 300))
                view.settings.javaScriptEnabled = true
                voice = Voice(activity, view, origin)
                WebViewCompat.addWebMessageListener(view, "testEvents", setOf(origin)) { _, message, _, _, _ ->
                    events.add(message.data!!)
                }
                view.webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                        val html = """
                            <!doctype html><script>
                            if (window.ciaobotNative?.phonon) testEvents.postMessage('supported');
                            window.addEventListener('ciao-voice', ({detail}) => {
                              if (detail.id === 'test') testEvents.postMessage(detail.text || detail.type);
                            });
                            const handlers = window.webkit.messageHandlers;
                            (handlers.ciaobotDictationModel?.postMessage({op:'status'}) ?? Promise.resolve({engine:'legacy'})).then(status => {
                              testEvents.postMessage(status.engine);
                              handlers.ciaoVoice.postMessage({
                              op:'speak', id:'test', language:'auto', output:'phonon',
                              text:'The library opens early every morning.', rate:1.5
                              });
                            });
                            </script>
                        """.trimIndent()
                        return WebResourceResponse("text/html", "UTF-8", html.byteInputStream())
                    }
                }
                view.loadUrl("$origin/")
            }
            try {
                assertEquals("supported", events.poll(60, TimeUnit.SECONDS))
                val engines = if (android.os.Build.VERSION.SDK_INT >= 31) setOf("android", "fluid", "nano") else setOf("legacy")
                assertTrue(events.poll(10, TimeUnit.SECONDS) in engines)
                for (event in listOf("loading", "Preparing Phonon…", "ready", "end")) {
                    assertEquals(event, events.poll(60, TimeUnit.SECONDS))
                }
            } finally {
                scenario.onActivity {
                    voice.destroy()
                    (view.parent as ViewGroup).removeView(view)
                    view.destroy()
                }
            }
        }
    }

    @Test fun repairsDamagedCopyAndSynthesizesNonSilentEnglish() {
        assertEquals("en", SpeechLanguage.detect("The library opens early every morning.", java.util.Locale.ITALY).language)
        assertTrue(TobyNative.available)
        val root = TobyAssets.directory(context)
        File(root, "config.json").writeText("corrupt")
        val path = TobyAssets.directory(context).absolutePath.toByteArray()
        val model = TobyNative.load(path)
        assertNotEquals(0L, model)
        try {
            val stream = TobyNative.start(model, "Hello from Toby.".toByteArray())
            assertNotEquals(0L, stream)
            try {
                val frame = FloatArray(1920)
                var audible = false
                var count = 0
                while (true) {
                    val n = TobyNative.next(stream, frame)
                    assertTrue(n in 0..frame.size)
                    if (n == 0) break
                    for (i in 0 until n) {
                        assertTrue(frame[i].isFinite())
                        if (kotlin.math.abs(frame[i]) > 0.001f) audible = true
                    }
                    count += n
                    assertTrue(count < 24000 * 30)
                }
                assertTrue(audible && count > 2400)
            } finally {
                TobyNative.stop(stream)
            }
        } finally {
            TobyNative.free(model)
        }
    }

    @Test fun stopsMidStreamAndCanPlayTheNextRequest() {
        val player = TobyPlayer(context)
        val first = LinkedBlockingQueue<TobyPlayer.Event>()
        val second = LinkedBlockingQueue<TobyPlayer.Event>()
        try {
            // The JNI boundary rejects embedded NUL before any audio is played.
            player.speak("invalid\u0000input", 1f) { first.add(it) }
            assertEquals(TobyPlayer.Event.FALLBACK, first.poll(60, TimeUnit.SECONDS))
            player.speak("Please stop reading this long sentence before it finishes.", 0.8f) { first.add(it) }
            assertEquals(TobyPlayer.Event.READY, first.poll(60, TimeUnit.SECONDS))
            player.stop()
            player.speak("Hi.", 1.25f) { second.add(it) }
            assertEquals(TobyPlayer.Event.READY, second.poll(60, TimeUnit.SECONDS))
            assertEquals(TobyPlayer.Event.END, second.poll(60, TimeUnit.SECONDS))
            assertTrue(first.isEmpty())
        } finally {
            player.destroy()
        }
    }
}
