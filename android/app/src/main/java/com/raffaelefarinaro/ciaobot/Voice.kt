package com.raffaelefarinaro.ciaobot

import android.Manifest.permission.RECORD_AUDIO
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.Locale
import java.util.UUID

internal fun allowsVoice(origin: String, mainFrame: Boolean, source: String, current: String?) =
    mainFrame && ServerAddress.matches(origin, source) && ServerAddress.matches(origin, current.orEmpty())

internal fun validListen(body: JSONObject): Boolean {
    val fields = setOf("op", "id", "language", "manual", "continuous")
    if (body.keys().asSequence().any { it !in fields }) return false
    for (key in listOf("manual", "continuous")) {
        if (body.has(key) && body.opt(key) !is Boolean) return false
    }
    return (!body.has("language") || body.opt("language") is String) &&
        ((body.opt("manual") == true) xor (body.opt("continuous") == true))
}

// Android ends a recognition request at silence. The PWA ends a take only on Finish.
internal class VoiceTake {
    private val words = mutableListOf<String>()
    var finishing = false
    fun segment(text: String?): String? {
        text?.trim()?.takeIf { it.isNotEmpty() }?.let(words::add)
        return if (finishing) words.joinToString(" ") else null
    }
}

internal fun offlineRank(target: Locale, candidate: Locale, network: Boolean, missing: Boolean): Int =
    when {
        network || missing || candidate.language != target.language -> 0
        candidate == target -> 2
        else -> 1
    }

class Voice(private val activity: ComponentActivity, private val view: WebView, origin: String,
            private val visible: () -> Boolean = { true }) {
    private val paired = requireNotNull(ServerAddress.parse(origin, scanned = true))
    private val main = Handler(Looper.getMainLooper())
    private var destroyed = false
    private var active: Request? = null
    private var dialog: AlertDialog? = null
    private var recognizer: SpeechRecognizer? = null
    private var engine: TextToSpeech? = null
    private var initialized = false
    private var permissionFor: Request? = null
    private val permission = activity.activityResultRegistry.register(
        "voice-${UUID.randomUUID()}", ActivityResultContracts.RequestPermission()
    ) { granted ->
        val request = permissionFor
        permissionFor = null
        if (request != null && active === request) {
            main.post {
                if (active !== request) return@post
                if (granted && foreground() && view.hasWindowFocus()) startSegment(request)
                else complete("error", "Allow microphone access and try again.")
            }
        }
    }

    private class Request(
        val id: String, val reply: JavaScriptReplyProxy, val locale: Locale,
        val text: String?, val rate: Float
    ) {
        val token = UUID.randomUUID().toString()
        val take = if (text == null) VoiceTake() else null
        fun emit(type: String, text: String = "") {
            val event = JSONObject().put("id", id).put("type", type).put("text", text)
            reply.postMessage(event.toString())
        }
    }

    // Replies go to the originating frame's proxy, never into a subsequently loaded page.
    private val script = if (
        WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
        WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
    ) {
        WebViewCompat.addWebMessageListener(view, CHANNEL, setOf(paired)) { _, message, source, frame, reply ->
            if (allowsVoice(paired, frame, source.toString(), view.url) &&
                message.type == WebMessageCompat.TYPE_STRING && foreground()
            ) receive(message.data.orEmpty(), reply)
        }
        WebViewCompat.addDocumentStartJavaScript(view, """
            (() => {
              if (window !== top) return;
              const port = window.$CHANNEL;
              port.onmessage = e => window.dispatchEvent(new CustomEvent('ciao-voice', {detail: JSON.parse(e.data)}));
              const handlers = (window.webkit ??= {}).messageHandlers ??= {};
              handlers.ciaoVoice = {postMessage: value => port.postMessage(JSON.stringify(value))};
              window.ciaoManualVoice = ${Build.VERSION.SDK_INT >= 31};
            })();
        """.trimIndent(), setOf(paired))
    } else null

    private fun foreground() = !destroyed && visible() && !activity.isFinishing && view.isShown &&
        activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
        ServerAddress.matches(paired, view.url.orEmpty())

    private fun receive(raw: String, reply: JavaScriptReplyProxy) {
        if (raw.length > 16384) return
        val body = runCatching { JSONObject(raw) }.getOrNull() ?: return
        val id = body.opt("id") as? String ?: return
        if (id.length !in 1..128) return
        val current = active
        when (val op = body.opt("op")) {
            "listen", "speak" -> {
                val tag = body.opt("language") as? String ?: "auto"
                val locale = if (tag == "auto") Locale.getDefault() else Locale.forLanguageTag(tag)
                val text = if (op == "speak") body.opt("text") as? String ?: return else null
                val rate = (body.opt("rate") as? Number)?.toFloat() ?: 1f
                val request = Request(id, reply, locale, text, rate)
                if (locale.language.isEmpty() || rate !in 0.5f..2f ||
                    (text != null && (text.isBlank() || text.length > TextToSpeech.getMaxSpeechInputLength())) ||
                    (text == null && !validListen(body))
                ) return request.emit("error", "Invalid voice request.")
                if (current != null) complete("error", "Voice request interrupted.")
                active = request
                if (text == null) confirm(request) else speak(request)
            }
            "finish", "cancel", "stop" -> {
                if (current == null || id != current.id || reply !== current.reply) return
                when (op) {
                    "finish" -> finish(current)
                    "cancel" -> if (current.take != null) release()
                    "stop" -> if (current.take == null) complete("end")
                }
            }
        }
    }

    private fun confirm(request: Request) {
        if (Build.VERSION.SDK_INT < 31 || !SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)) {
            return complete("error", "On-device dictation requires Android 12 and a local speech recognizer.")
        }
        request.emit("preparing")
        dialog = AlertDialog.Builder(activity)
            .setTitle("Start dictation?")
            .setMessage("Use the microphone for this recording? Speech is recognized on this device. The transcript goes to $paired.")
            .setNegativeButton(android.R.string.cancel) { _, _ -> decline(request) }
            .setOnCancelListener { decline(request) }
            .setPositiveButton("Record") { _, _ ->
                if (request !== active || !foreground()) return@setPositiveButton
                if (activity.checkSelfPermission(RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    startSegment(request)
                } else {
                    permissionFor = request
                    permission.launch(RECORD_AUDIO)
                }
            }.show()
    }

    private fun decline(request: Request) {
        if (active === request) complete("error", "Dictation cancelled.")
    }

    private fun startSegment(request: Request) {
        if (active !== request || Build.VERSION.SDK_INT < 31) return
        if (!foreground()) return stop()
        try {
            val service = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
            recognizer = service
            service.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {
                    if (recognizer === service) request.emit("recording")
                }
                override fun onResults(results: Bundle?) {
                    segment(results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull())
                }
                override fun onError(error: Int) {
                    if (recognizer !== service) return
                    when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> segment(null)
                        else -> complete("error", "On-device dictation failed. Check microphone access and installed speech languages.")
                    }
                }
                private fun segment(words: String?) {
                    if (recognizer !== service) return
                    recognizer = null
                    service.destroy()
                    val result = request.take!!.segment(words)
                    if (result != null) complete("final", result)
                    else main.postDelayed({ if (active === request) startSegment(request) }, 200)
                }
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onPartialResults(partialResults: Bundle?) {}
                override fun onEvent(eventType: Int, params: Bundle?) {}
            })
            service.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, request.locale.toLanguageTag())
                putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            })
        } catch (_: RuntimeException) {
            complete("error", "On-device speech recognition unavailable.")
        }
    }

    private fun finish(request: Request) {
        val take = request.take ?: return
        if (take.finishing) return
        take.finishing = true
        val service = recognizer ?: return complete("final", take.segment(null).orEmpty())
        service.stopListening()
        main.postDelayed({ if (active === request) complete("error", "Dictation timed out.") }, 8000)
    }

    private fun speak(request: Request) {
        request.emit("loading")
        if (initialized) return play(request)
        if (engine != null) return
        engine = TextToSpeech(activity.applicationContext) { status ->
            main.post {
                if (destroyed) return@post
                initialized = status == TextToSpeech.SUCCESS
                if (!initialized) {
                    engine?.shutdown()
                    engine = null
                }
                active?.takeIf { it.text != null }?.let(::play)
            }
        }
    }

    private fun play(request: Request) {
        if (!foreground()) return stop()
        val tts = engine ?: return complete("error", NO_VOICE)
        val voice = tts.voices.orEmpty().mapNotNull { voice ->
            val rank = offlineRank(request.locale, voice.locale, voice.isNetworkConnectionRequired,
                TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED in voice.features.orEmpty())
            if (rank == 0) null else rank to voice
        }.maxByOrNull { it.first }?.second
        if (voice == null || tts.setVoice(voice) != TextToSpeech.SUCCESS || tts.voice?.name != voice.name ||
            tts.setSpeechRate(request.rate) != TextToSpeech.SUCCESS
        ) return complete("error", NO_VOICE)
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            private fun event(token: String?, type: String) {
                main.post {
                    if (active !== request || request.token != token) return@post
                    if (type == "ready") request.emit(type)
                    else complete(type, if (type == "error") NO_VOICE else "")
                }
            }
            override fun onStart(id: String?) = event(id, "ready")
            override fun onDone(id: String?) = event(id, "end")
            @Deprecated("Required by UtteranceProgressListener")
            override fun onError(id: String?) = event(id, "error")
        })
        if (tts.speak(requireNotNull(request.text), TextToSpeech.QUEUE_FLUSH, Bundle(), request.token) != TextToSpeech.SUCCESS) {
            complete("error", NO_VOICE)
        }
    }

    private fun complete(type: String, text: String = "") {
        val request = active ?: return
        release()
        request.emit(type, text)
    }

    fun pause() {
        if (permissionFor == null) stop()
    }

    fun stop() {
        complete("error", if (permissionFor != null) "After allowing microphone access, try again."
            else "Voice request interrupted.")
    }

    private fun release() {
        active = null
        permissionFor = null
        dialog?.dismiss()
        dialog = null
        val service = recognizer
        recognizer = null
        service?.cancel()
        service?.destroy()
        if (initialized) engine?.stop()
    }

    fun destroy() {
        if (destroyed) return
        destroyed = true
        release()
        permission.unregister()
        engine?.shutdown()
        engine = null
        initialized = false
        script?.remove()
        if (script != null) WebViewCompat.removeWebMessageListener(view, CHANNEL)
    }

    private companion object {
        const val CHANNEL = "ciaoAndroidVoice"
        const val NO_VOICE = "Install an offline text-to-speech voice for this language."
    }
}
