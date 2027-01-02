package com.raffaelefarinaro.ciaobot

import android.graphics.Bitmap
import android.os.Build
import android.speech.SpeechRecognizer
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class VoiceBridgeTest {
    @get:Rule val screen = createAndroidComposeRule<MainActivity>()

    @Test fun homeListenSurvivesPushState() = checkConsent("listen(); navigate()")

    @Test fun chatListenAfterPushStateGetsConsent() = checkConsent("navigate(); listen()")

    @Test fun modelOperationsAskFirstAndReportBothModels() {
        if (Build.VERSION.SDK_INT < 31) return
        withPage { evaluate ->
            for ((op, title) in listOf(
                "download" to "Download and use Fluid Speech Pro (801 MB) from Hugging Face?",
                "download-nano" to "Download and use Cohere Nano (479 MB) from Hugging Face?",
                "cancel-nano" to "Cancel the Cohere Nano download?",
                "nano" to "Use Cohere Nano for dictation?",
                "remove-nano" to "Remove Cohere Nano?"
            )) {
                evaluate("""
                    window.reply = null;
                    webkit.messageHandlers.ciaobotDictationModel.postMessage({op:'$op'}).then(r => reply = r);
                """.trimIndent())
                cancelDialog(title)
                screen.waitUntil(5000) { evaluate("reply !== null") == "true" }
                assertEquals(
                    """["absent","android",false,"absent",0,false,false]""",
                    evaluate("""[reply.state, reply.engine, reply.canRemove,
                        reply.nano.state, reply.nano.progress, reply.nano.canRemove, reply.nano.canCancel]""")
                )
            }
        }
    }

    private fun cancelDialog(title: String) {
        val ui = InstrumentationRegistry.getInstrumentation().uiAutomation
        screen.waitUntil(5000) {
            val root = ui.rootInActiveWindow ?: return@waitUntil false
            root.packageName == screen.activity.packageName &&
                root.findAccessibilityNodeInfosByText(title).isNotEmpty() &&
                root.findAccessibilityNodeInfosByText(screen.activity.getString(android.R.string.cancel))
                    .singleOrNull { it.isClickable }?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
        }
    }

    private fun checkConsent(sequence: String) = withPage { evaluate ->
        evaluate("""
            window.events = [];
            addEventListener('ciao-voice', ({detail}) =>
              events.push([detail.id, detail.type, detail.text].join(':')));
            function navigate() { history.pushState({}, '', '/chat/new'); }
            function listen() {
              webkit.messageHandlers.ciaoVoice.postMessage({
                op:'listen', id:'home', language:'auto', manual:true
              });
            }
            $sequence;
        """.trimIndent())
        screen.waitUntil(5000) { evaluate("events.length") != "0" }
        assertEquals("\"/chat/new\"", evaluate("location.pathname"))
        // AOSP emulators may lack an offline recognizer. They must still answer listen.
        if (Build.VERSION.SDK_INT < 31 || (SpeechModels.selected(screen.activity) == null &&
                !SpeechRecognizer.isOnDeviceRecognitionAvailable(screen.activity))) {
            assertEquals(
                """["home:error:On-device dictation requires Android 12 and a local speech recognizer."]""",
                evaluate("events")
            )
            return@withPage
        }
        assertEquals("""["home:preparing:"]""", evaluate("events"))
        cancelDialog("Start dictation?")
        screen.waitUntil(5000) { evaluate("events.length") == "2" }
        assertEquals("""["home:preparing:","home:error:Dictation cancelled."]""", evaluate("events"))
    }

    private fun withPage(block: ((String) -> String) -> Unit) {
        val origin = "https://voice.invalid"
        val loaded = CompletableFuture<Unit>()
        val activity = screen.activity
        lateinit var voice: Voice
        val web = screen.runOnIdle {
            WebView(activity).apply {
                settings.javaScriptEnabled = true
                voice = Voice(activity, this, origin)
                webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                        WebResourceResponse("text/html", "utf-8", "<!doctype html>".byteInputStream())

                    // Browser stops capture on document loads, not history updates.
                    override fun onPageStarted(view: WebView, url: String, icon: Bitmap?) = voice.stop()
                    override fun onPageFinished(view: WebView, url: String) {
                        loaded.complete(Unit)
                    }
                }
                activity.addContentView(this, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
                loadUrl("$origin/")
            }
        }
        fun evaluate(script: String): String {
            val result = CompletableFuture<String>()
            screen.runOnUiThread { web.evaluateJavascript(script) { result.complete(it) } }
            return result.get(5, TimeUnit.SECONDS)
        }
        try {
            loaded.get(15, TimeUnit.SECONDS)
            block(::evaluate)
        } finally {
            screen.runOnIdle {
                voice.destroy()
                (web.parent as ViewGroup).removeView(web)
                web.destroy()
            }
        }
    }
}
