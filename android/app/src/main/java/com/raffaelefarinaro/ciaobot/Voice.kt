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
import android.speech.ModelDownloadListener
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import com.carrotsearch.labs.langid.LangIdV3
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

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

internal fun speechPack(target: Locale, tags: List<String>, auto: Boolean): Locale? =
    tags.map { Locale.forLanguageTag(it.replace('_', '-')) }
        .filter { it.language == target.language && it.language.isNotEmpty() }
        .filter { auto || target.country.isEmpty() || it.country == target.country }
        .maxByOrNull { if (it.country == target.country) 1 else 0 }

internal fun recognitionError(code: Int, locale: Locale): String = when (code) {
    SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE ->
        tr("Install the offline speech pack for {language} in Android settings, then try again.", "language" to locale.toLanguageTag())
    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED ->
        tr("Android cannot dictate offline in {language}. Choose another language in Settings → Voice.", "language" to locale.toLanguageTag())
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> tr("Allow microphone access for Ciaobot in Android settings.")
    SpeechRecognizer.ERROR_AUDIO -> tr("Android couldn’t record audio. Check the microphone and try again.")
    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> tr("Android speech recognition is busy. Try again in a moment.")
    SpeechRecognizer.ERROR_TOO_MANY_REQUESTS -> tr("Android paused speech recognition. Wait a moment and try again.")
    else -> tr("Android’s offline recognizer stopped (error {code}). Try again.", "code" to code)
}

// Android ends a recognition request at silence. The PWA ends a take only on Finish.
internal class VoiceTake {
    // A downloaded model adds its phrases from the decoder thread.
    private val words = CopyOnWriteArrayList<String>()
    private var busy = 0
    @Volatile var finishing = false
    val text get() = words.joinToString(" ")
    fun segment(text: String?): String? {
        busy = 0
        text?.trim()?.takeIf { it.isNotEmpty() }?.let(words::add)
        return if (finishing) this.text else null
    }
    /** The preceding segment can still hold the recognizer. No speech was heard yet, so try again. */
    fun retries(error: Int) = error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY && !finishing &&
        words.isNotEmpty() && busy++ < 3
}

/** An error after recognized phrases carries them in `words`. The page keeps them as an unsent draft. */
internal fun voiceEvent(id: String, type: String, text: String, mic: Double? = null, take: VoiceTake? = null): JSONObject {
    val event = JSONObject().put("id", id).put("type", type).put("text", text)
    if (mic != null) event.put("mic", mic)
    if (type == "error") take?.text?.takeIf { it.isNotEmpty() }?.let { event.put("words", it) }
    return event
}

internal fun offlineRank(target: Locale, candidate: Locale, network: Boolean, missing: Boolean): Int =
    when {
        network || missing || candidate.language != target.language -> 0
        candidate == target -> 2
        else -> 1
    }

// The model is packaged in the app. Keep chat text off remote language services.
internal object SpeechLanguage {
    private val detector by lazy { LangIdV3() }
    @Synchronized fun detect(text: String, fallback: Locale): Locale {
        if (text.count { it.isLetter() } < 8) return fallback
        return try {
            val result = detector.classify(text, true)
            if (result.confidence < 0.85f || result.langCode == fallback.language) fallback
            else Locale.forLanguageTag(result.langCode)
        } catch (_: RuntimeException) {
            fallback
        }
    }
}

class Voice(private val activity: ComponentActivity, private val view: WebView, origin: String,
            private val visible: () -> Boolean = { true }) {
    private val paired = requireNotNull(ServerAddress.parse(origin, scanned = true))
    private val main = Handler(Looper.getMainLooper())
    private var destroyed = false
    private var active: Request? = null
    private var dialog: AlertDialog? = null
    private var recognizer: SpeechRecognizer? = null
    private var modelCapture: SpeechModelCapture? = null
    private var captureJob: Job? = null
    private var modelDialog: AlertDialog? = null
    private val modelsSupported = Build.VERSION.SDK_INT >= 31 && android.os.Process.is64Bit()
    private var packTimeout: Runnable? = null
    private var downloadingPack = false
    private var engine: TextToSpeech? = null
    private var toby: TobyPlayer? = null
    private var detection: Job? = null
    private var awaitingEngine: Request? = null
    private var engineGeneration = 0
    private var engineTimeout: Runnable? = null
    private var initialized = false
    private var permissionFor: Request? = null
    private val permission = activity.activityResultRegistry.register(
        "voice-${UUID.randomUUID()}", ActivityResultContracts.RequestPermission()
    ) { granted ->
        val request = permissionFor
        permissionFor = null
        if (request != null && active === request) {
            activity.lifecycleScope.launch {
                activity.lifecycle.withResumed {
                    if (active !== request) return@withResumed
                    if (!granted) complete("error", tr("Allow microphone access and try again."))
                    else startCapture(request)
                }
            }
        }
    }

    private class Request(
        val id: String, val reply: JavaScriptReplyProxy, var locale: Locale,
        val text: String?, val rate: Float, val autoLanguage: Boolean
    ) {
        val token = UUID.randomUUID().toString()
        val take = if (text == null) VoiceTake() else null
        var checkedPacks = false
        var earlyTranscript: String? = null
        fun emit(type: String, text: String = "", mic: Double? = null) {
            reply.postMessage(voiceEvent(id, type, text, mic, take).toString())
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
              const pending = new Map();
              let serial = 0;
              port.onmessage = e => {
                const detail = JSON.parse(e.data);
                if (detail.model) pending.get(detail.id)?.(detail.model);
                else window.dispatchEvent(new CustomEvent('ciao-voice', {detail}));
              };
              const handlers = (window.webkit ??= {}).messageHandlers ??= {};
              if ($modelsSupported) handlers.ciaobotDictationModel = {
                postMessage: ({op}) => new Promise((resolve, reject) => {
                  const id = 'model-' + ++serial;
                  const timer = setTimeout(() => { pending.delete(id); reject(); }, op === 'status' ? 3000 : 120000);
                  pending.set(id, value => { clearTimeout(timer); pending.delete(id); resolve(value); });
                  port.postMessage(JSON.stringify({op:'model', action:op, id}));
                })
              };
              handlers.ciaoVoice = {postMessage: value => port.postMessage(JSON.stringify(value))};
              window.ciaoManualVoice = ${Build.VERSION.SDK_INT >= 31};
              (window.ciaobotNative ??= {}).phonon = ${TobyNative.available};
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
            "model" -> if (modelsSupported) modelAction(id, body.optString("action"), reply)
            "listen", "speak" -> {
                val tag = body.opt("language") as? String ?: "auto"
                val locale = if (tag == "auto") Locale.getDefault() else Locale.forLanguageTag(tag)
                val text = if (op == "speak") body.opt("text") as? String ?: return else null
                val rate = (body.opt("rate") as? Number)?.toFloat() ?: 1f
                val request = Request(id, reply, locale, text, rate, tag == "auto")
                if (locale.language.isEmpty() || rate !in 0.5f..2f ||
                    (text != null && (text.isBlank() || text.length > TextToSpeech.getMaxSpeechInputLength())) ||
                    (text == null && !validListen(body))
                ) return request.emit("error", tr("Invalid voice request."))
                if (current != null) complete("error", tr("Voice request interrupted."))
                active = request
                if (text == null) return confirm(request)
                if (!TobyNative.available) return speak(request)
                val output = body.opt("output") as? String
                detection = activity.lifecycleScope.launch {
                    if (tag == "auto") {
                        request.emit("loading")
                        request.locale = withContext(Dispatchers.Default) { SpeechLanguage.detect(text, locale) }
                    }
                    if (active !== request) return@launch
                    if (!foreground()) return@launch stop()
                    if (useToby(request.locale, output)) speakToby(request) else speak(request)
                }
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

    private fun modelAction(id: String, action: String, reply: JavaScriptReplyProxy) {
        fun respond(op: String) {
            val status = SpeechModels.action(activity, op)
            reply.postMessage(JSONObject().put("id", id).put("model", status).toString())
        }
        if (action == "status" || modelDialog != null || active?.take != null) return respond("status")
        val selected = SpeechModels.selected(activity)
        val title = when (action) {
            "download" -> tr("Download and use Fluid Speech Pro (801 MB) from Hugging Face?")
            "remove" -> if (selected === SpeechModels.fluid) tr("Remove Fluid Speech Pro and use Android dictation?")
                else tr("Remove {model}?", "model" to "Fluid Speech Pro")
            "cancel" -> tr("Cancel the Fluid Speech Pro download?")
            "fluid" -> tr("Use Fluid Speech Pro for dictation?")
            "download-nano" -> tr("Download and use Cohere Nano (479 MB) from Hugging Face?")
            "remove-nano" -> if (selected === SpeechModels.nano) tr("Remove Cohere Nano and use Android dictation?")
                else tr("Remove {model}?", "model" to "Cohere Nano")
            "cancel-nano" -> tr("Cancel the Cohere Nano download?")
            "nano" -> tr("Use Cohere Nano for dictation?")
            "android" -> tr("Use Android for dictation?")
            else -> return respond("status")
        }
        modelDialog = AlertDialog.Builder(activity).setTitle(title)
            .setMessage(tr("This change applies to every server on this device."))
            .setPositiveButton(tr("OK")) { source, _ ->
                if (source === modelDialog && foreground() && active?.take == null) respond(action) else respond("status")
            }
            .setNegativeButton(tr("Cancel")) { _, _ -> respond("status") }
            .setOnCancelListener { respond("status") }
            .setOnDismissListener { if (it === modelDialog) modelDialog = null }.show()
    }

    private fun newCapture(request: Request): SpeechModelCapture? {
        val model = (if (modelsSupported) SpeechModels.selected(activity) else null) ?: return null
        val language = model.language(request.locale.language, request.autoLanguage) ?: return null
        return SpeechModelCapture(model, language, request.take!!)
    }

    private fun confirm(request: Request) {
        if (Build.VERSION.SDK_INT < 31 || (newCapture(request) == null && !SpeechRecognizer.isOnDeviceRecognitionAvailable(activity))) {
            return complete("error", tr("On-device dictation requires Android 12 and a local speech recognizer."))
        }
        request.emit("preparing")
        dialog = AlertDialog.Builder(activity)
            .setTitle(tr("Start dictation?"))
            .setMessage(tr("Use the microphone for this recording? Speech is recognized on this device. The transcript goes to {server}.", "server" to paired))
            .setNegativeButton(tr("Cancel")) { _, _ -> decline(request) }
            .setOnCancelListener { decline(request) }
            .setPositiveButton(tr("Record")) { _, _ ->
                if (request !== active || !foreground()) return@setPositiveButton
                if (activity.checkSelfPermission(RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    startCapture(request)
                } else {
                    permissionFor = request
                    permission.launch(RECORD_AUDIO)
                }
            }.show()
    }

    private fun decline(request: Request) {
        if (active === request) complete("error", tr("Dictation cancelled."))
    }

    private fun startCapture(request: Request) {
        if (!foreground()) return stop()
        val session = newCapture(request) ?: return startSegment(request)
        modelCapture = session
        var started = false
        captureJob = activity.lifecycleScope.launch {
            val transcript = try {
                withContext(Dispatchers.Default) {
                    session.run(activity.applicationContext, {
                        check(active === request && foreground())
                        started = true
                        // The page reads "fluid" as any downloaded model.
                        request.emit("recording", "fluid")
                    }) { peak ->
                        main.post {
                            if (active === request) request.emit("level", mic = peak / 32768.0)
                        }
                    }
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            } catch (_: LinkageError) {
                null
            }
            if (active !== request) return@launch
            modelCapture = null
            if (!foreground()) return@launch stop()
            if (transcript != null) {
                if (session.overloaded && request.take?.finishing == false) {
                    dialog = AlertDialog.Builder(activity).setTitle(tr("Recording stopped"))
                        .setMessage(tr("Transcription fell behind. Tap Stop to insert the words recorded so far."))
                        .setPositiveButton(tr("OK"), null).show()
                    request.earlyTranscript = transcript
                    return@launch
                }
                return@launch complete("final", transcript)
            }
            // Once speech has started we cannot silently replace it with a new recording.
            if (!started && request.take?.finishing == false) startSegment(request)
            else complete("error", if (session.model === SpeechModels.nano)
                tr("Cohere Nano could not transcribe this recording. Try Android in Settings → Voice.")
                else tr("Fluid Speech Pro could not transcribe this recording. Try Android in Settings → Voice."))
        }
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
                        SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE, SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED ->
                            if (request.take?.finishing == true) segment(null)
                            else if (Build.VERSION.SDK_INT >= 33 && !request.checkedPacks) checkPacks(request, service, error)
                            else complete("error", recognitionError(error, request.locale))
                        else -> if (request.take!!.retries(error)) restart(500)
                            else complete("error", recognitionError(error, request.locale))
                    }
                }
                private fun segment(words: String?) {
                    if (recognizer !== service) return
                    val result = request.take!!.segment(words)
                    if (result != null) complete("final", result) else restart(200)
                }
                private fun restart(delay: Long) {
                    recognizer = null
                    service.destroy()
                    main.postDelayed({ if (active === request) startSegment(request) }, delay)
                }
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onPartialResults(partialResults: Bundle?) {}
                override fun onEvent(eventType: Int, params: Bundle?) {}
            })
            service.startListening(listenIntent(request.locale))
        } catch (_: RuntimeException) {
            complete("error", tr("On-device speech recognition unavailable."))
        }
    }

    private fun listenIntent(locale: Locale) = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale.toLanguageTag())
        putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
    }

    @androidx.annotation.RequiresApi(33)
    private fun checkPacks(request: Request, service: SpeechRecognizer, error: Int) {
        request.checkedPacks = true
        fun resolve(support: RecognitionSupport?) {
            if (active !== request || recognizer !== service || packTimeout == null) return
            packTimeout?.let(main::removeCallbacks)
            packTimeout = null
            recognizer = null
            service.destroy()
            if (!foreground()) return stop()
            if (request.take?.finishing == true) return complete("final", request.take.segment(null).orEmpty())
            val target = request.locale
            fun match(tags: List<String>) = speechPack(target, tags, request.autoLanguage)
            val installed = match(support?.installedOnDeviceLanguages.orEmpty())
            if (installed != null && installed != target) {
                request.locale = installed
                return startSegment(request)
            }
            if (match(support?.pendingOnDeviceLanguages.orEmpty()) != null) {
                return complete("error", tr("Android is downloading {language}. Try dictation when it finishes.", "language" to target.getDisplayLanguage(Language.locale)))
            }
            val pack = match(support?.supportedOnDeviceLanguages.orEmpty())
                ?: if (error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE) target else null
            if (pack == null) return complete("error", recognitionError(error, target))
            offerPack(request, pack)
        }
        packTimeout = Runnable { resolve(null) }.also { main.postDelayed(it, 5000) }
        try {
            service.checkRecognitionSupport(listenIntent(request.locale), activity.mainExecutor,
                object : RecognitionSupportCallback {
                    override fun onSupportResult(support: RecognitionSupport) = resolve(support)
                    override fun onError(error: Int) = resolve(null)
                })
        } catch (_: RuntimeException) {
            resolve(null)
        }
    }

    @androidx.annotation.RequiresApi(33)
    private fun offerPack(request: Request, pack: Locale) {
        val language = pack.getDisplayName(Language.locale)
        dialog = AlertDialog.Builder(activity)
            .setTitle(tr("Download offline dictation?"))
            .setMessage(tr("Android needs the {language} speech pack. Recording has stopped. Download the pack, then tap the microphone again.", "language" to language))
            .setNegativeButton(tr("Cancel")) { _, _ -> decline(request) }
            .setOnCancelListener { decline(request) }
            .setPositiveButton(tr("Download")) { _, _ ->
                if (active !== request || !foreground()) return@setPositiveButton
                downloadingPack = true
                val pending = tr("Requested {language} from Android. Try dictation when the download finishes.", "language" to language)
                fun finishDownload(message: String) {
                    if (active !== request || !downloadingPack) return
                    packTimeout?.let(main::removeCallbacks)
                    packTimeout = null
                    recognizer?.destroy()
                    recognizer = null
                    // Android can present its own confirmation activity. The page
                    // ignores events while hidden; finish only once it is visible.
                    activity.lifecycleScope.launch {
                        activity.lifecycle.withResumed {
                            if (active === request) complete("error", message)
                        }
                    }
                }
                try {
                    val service = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
                    recognizer = service
                    val intent = listenIntent(pack)
                    fun schedule() {
                        service.triggerModelDownload(intent)
                        // Android 13 does not report completion. Allow the service to bind.
                        packTimeout = Runnable { finishDownload(pending) }.also { main.postDelayed(it, 3000) }
                    }
                    if (Build.VERSION.SDK_INT >= 34) {
                        packTimeout = Runnable { finishDownload(pending) }.also { main.postDelayed(it, 30000) }
                        service.triggerModelDownload(intent, activity.mainExecutor, object : ModelDownloadListener {
                            override fun onProgress(completedPercent: Int) {}
                            override fun onSuccess() = finishDownload(tr("{language} is ready. Tap the microphone to dictate.", "language" to language))
                            override fun onScheduled() = finishDownload(pending)
                            override fun onError(error: Int) {
                                if (active !== request || recognizer !== service) return
                                if (error == SpeechRecognizer.ERROR_CANNOT_LISTEN_TO_DOWNLOAD_EVENTS) {
                                    packTimeout?.let(main::removeCallbacks)
                                    try { schedule() } catch (_: RuntimeException) {
                                        finishDownload(recognitionError(SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE, pack))
                                    }
                                } else finishDownload(recognitionError(SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE, pack))
                            }
                        })
                    } else schedule()
                } catch (_: RuntimeException) {
                    finishDownload(recognitionError(SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE, pack))
                }
            }.show()
    }

    private fun finish(request: Request) {
        val take = request.take ?: return
        if (take.finishing) return
        take.finishing = true
        request.earlyTranscript?.let { return complete("final", it) }
        modelCapture?.let { it.finish(); return }
        if (packTimeout != null || downloadingPack) return complete("final", take.segment(null).orEmpty())
        val service = recognizer ?: return complete("final", take.segment(null).orEmpty())
        service.stopListening()
        main.postDelayed({ if (active === request) complete("error", tr("Dictation timed out.")) }, 8000)
    }

    private fun speakToby(request: Request) {
        // Stays English: the page matches these words to show its preparing state.
        request.emit("loading", "Preparing Phonon…")
        val player = toby ?: TobyPlayer(activity.applicationContext).also { toby = it }
        player.speak(requireNotNull(request.text), request.rate) { event ->
            main.post {
                if (active !== request) return@post
                if (!foreground()) return@post stop()
                when (event) {
                    TobyPlayer.Event.READY -> request.emit("ready")
                    TobyPlayer.Event.END -> complete("end")
                    TobyPlayer.Event.FALLBACK -> {
                        request.emit("fallback", tr("Phonon unavailable. Using Android voice."))
                        speak(request)
                    }
                    TobyPlayer.Event.ERROR -> complete("error", tr("Phonon playback interrupted."))
                }
            }
        }
    }

    private fun speak(request: Request) {
        request.emit("loading")
        if (initialized) return play(request)
        awaitingEngine = request
        watchEngine(request, 15000L)
        if (engine != null) return
        val generation = ++engineGeneration
        engine = TextToSpeech(activity.applicationContext) { status ->
            main.post {
                if (destroyed || generation != engineGeneration) return@post
                initialized = status == TextToSpeech.SUCCESS
                if (!initialized) {
                    engine?.shutdown()
                    engine = null
                }
                val pending = awaitingEngine
                awaitingEngine = null
                if (pending != null && active === pending) play(pending)
            }
        }
    }

    private fun watchEngine(request: Request, timeout: Long) {
        engineTimeout?.let(main::removeCallbacks)
        engineTimeout = Runnable {
            if (active !== request) return@Runnable
            engineGeneration++
            engine?.shutdown()
            engine = null
            initialized = false
            complete("error", tr("Android speech timed out. Try again."))
        }.also { main.postDelayed(it, timeout) }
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
        val text = requireNotNull(request.text)
        watchEngine(request, 30000L + (text.length * 300 / request.rate).toLong())
        if (tts.speak(text, TextToSpeech.QUEUE_FLUSH, Bundle(), request.token) != TextToSpeech.SUCCESS) {
            complete("error", NO_VOICE)
        }
    }

    private fun complete(type: String, text: String = "") {
        val request = active ?: return
        release()
        request.emit(type, text)
    }

    fun pause() {
        // Downloading uses a separate recognizer that never starts listening.
        if (permissionFor == null && !downloadingPack) stop()
    }

    fun stop() {
        modelDialog?.dismiss()
        modelDialog = null
        complete("error", if (permissionFor != null) tr("After allowing microphone access, try again.")
            else tr("Voice request interrupted."))
    }

    private fun release() {
        active = null
        modelCapture?.finish()
        captureJob?.cancel()
        captureJob = null
        modelCapture = null
        detection?.cancel()
        detection = null
        awaitingEngine = null
        engineTimeout?.let(main::removeCallbacks)
        engineTimeout = null
        packTimeout?.let(main::removeCallbacks)
        packTimeout = null
        downloadingPack = false
        toby?.stop()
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
        modelDialog?.dismiss()
        release()
        toby?.destroy()
        toby = null
        permission.unregister()
        engine?.shutdown()
        engine = null
        initialized = false
        script?.remove()
        if (script != null) WebViewCompat.removeWebMessageListener(view, CHANNEL)
    }

    private companion object {
        const val CHANNEL = "ciaoAndroidVoice"
        val NO_VOICE get() = tr("Install an offline text-to-speech voice for this language.")
    }
}
