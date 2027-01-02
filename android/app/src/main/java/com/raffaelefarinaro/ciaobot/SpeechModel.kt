package com.raffaelefarinaro.ciaobot

import android.content.Context
import com.k2fsa.sherpa.onnx.*
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import kotlin.math.sqrt
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

internal data class ModelFile(
    val name: String, val bytes: Long, val sha: String, val bundled: Boolean = false
) {
    fun verify(input: InputStream, output: OutputStream? = null, progress: (Long) -> Unit = {}) {
        val hash = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(128 * 1024)
        var size = 0L
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            size += n
            check(size <= bytes)
            hash.update(buffer, 0, n)
            output?.write(buffer, 0, n)
            progress(size)
        }
        check(size == bytes && hash.digest().joinToString("") { "%02x".format(it) } == sha)
    }
}

/** An optional recognizer. Its id names the preference, install directory and bridge operations. */
internal class SpeechModel(
    val id: String, private val url: String, private val detectsLanguage: Boolean,
    languages: String, val files: List<ModelFile>,
    private val config: (path: (String) -> String, language: String) -> OfflineModelConfig
) {
    /** Ends with the pinned revision, so a new one is a new install. */
    val folder = "$id-${url.removeSuffix("/").substringAfterLast("/")}"
    private val languages = languages.split(" ")
    // Keeps removal out of active native decodes. Downloading one model never blocks the other.
    private val lock = Mutex()
    var state: String? = null
    @Volatile var progress = 0.0

    fun directory(context: Context) = File(context.noBackupFilesDir, folder)
    fun partial(context: Context) = File(context.noBackupFilesDir, "$id.partial")

    /** The language to request, or null when Android's recognizer must take over. */
    fun language(requested: String, auto: Boolean): String? = when {
        auto && detectsLanguage -> "auto"
        requested in languages -> requested
        else -> null
    }

    fun status(context: Context): JSONObject {
        val installed = directory(context).isDirectory
        return JSONObject().put("state", state ?: if (installed) "installed" else "absent")
            .put("progress", progress).put("canRemove", installed)
    }

    suspend fun clean(context: Context) = lock.withLock { partial(context).deleteRecursively() }

    suspend fun replace(context: Context, install: Boolean) = lock.withLock {
        check(directory(context).deleteRecursively())
        check(partial(context).deleteRecursively())
        if (install) install(context)
    }

    private suspend fun install(context: Context) {
        val stage = partial(context)
        val total = files.sumOf { it.bytes }
        val client = OkHttpClient.Builder().followSslRedirects(false).build()
        val task = currentCoroutineContext()
        try {
            check(stage.mkdirs() && stage.usableSpace > total)
            var done = 0L
            for (file in files) {
                task.ensureActive()
                fun save(input: InputStream) = File(stage, file.name).outputStream().use { out ->
                    file.verify(input, out) {
                        task.ensureActive()
                        progress = (done + it).toDouble() / total
                    }
                }
                if (file.bundled) context.assets.open("$id/${file.name}").use(::save)
                else client.newCall(Request.Builder().url(url + file.name).build()).execute().use { response ->
                    check(response.isSuccessful)
                    requireNotNull(response.body).byteStream().use(::save)
                }
                done += file.bytes
            }
            task.ensureActive()
            check(stage.renameTo(directory(context)))
        } finally {
            stage.deleteRecursively()
        }
    }

    suspend fun use(context: Context, language: String, block: suspend (OfflineRecognizer) -> Unit) = lock.withLock {
        val dir = directory(context)
        for (file in files) {
            val task = currentCoroutineContext()
            File(dir, file.name).inputStream().use { file.verify(it) { task.ensureActive() } }
        }
        val model = OfflineRecognizer(null, OfflineRecognizerConfig(
            modelConfig = config({ File(dir, it).path }, language).copy(numThreads = 3)
        ))
        try { block(model) } finally { model.release() }
    }

    companion object {
        fun decode(model: OfflineRecognizer, samples: FloatArray): String {
            val stream = model.createStream()
            return try {
                stream.acceptWaveform(samples, 16000)
                model.decode(stream)
                model.getResult(stream).text.trim()
            } finally { stream.release() }
        }

        /** The sound and half a second around it, or null when that would remove less than 0.2 s.
         *  Measured against the loudest moment, because room noise alone can pass a fixed level. */
        fun withoutSilence(samples: FloatArray): FloatArray? {
            val frame = 320
            val margin = 8000
            val levels = (samples.indices step frame).map { start ->
                val end = minOf(start + frame, samples.size)
                var sum = 0.0
                for (i in start until end) sum += samples[i] * samples[i]
                sqrt(sum / (end - start))
            }
            val loud = (levels.maxOrNull() ?: return null) * 0.1
            val first = levels.indexOfFirst { it > loud }
            if (first < 0) return null
            val start = maxOf(0, first * frame - margin)
            val end = minOf(samples.size, (levels.indexOfLast { it > loud } + 1) * frame + margin)
            return if (samples.size - (end - start) < 3200) null else samples.copyOfRange(start, end)
        }
    }
}

internal object SpeechModels {
    val fluid = SpeechModel("fluid",
        "https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx/resolve/fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581/",
        detectsLanguage = true,
        "bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro sk sl es sv ru uk", listOf(
        ModelFile("encoder-model.int8.onnx", 955592, "07ad77459bd3bb165c2c53e978ed1dfd64c6e129b18af2ec5ee38343be1d4451"),
        ModelFile("encoder-model.int8.onnx.data", 745971712, "d2f8bfbb1fa399f207cde85aa3fabee0d67f6730cb31cbf31832c10de69f9c3c"),
        ModelFile("decoder.int8.onnx", 4797, "0bd3e225124a8a90373e500f62516270fd85fdf42237aa569489b232d21cac08"),
        ModelFile("decoder.int8.onnx.data", 47251456, "632c3cbf59d3e52d2f7f4dda3bf8e28c045f7a3bb3dbef0f44529ba63926efaa"),
        ModelFile("joiner.int8.onnx", 2754, "c0e995b659ed5e15fc0c38408ee56cd9a03e6d3329f304c32b9d5017c8cdd381"),
        ModelFile("joiner.int8.onnx.data", 6564352, "7473427ab99417fae8cf7025ba11507cb5dcc223194bae2f79064dde0936d0af"),
        ModelFile("vocab.txt", 93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d")
    )) { path, _ ->
        OfflineModelConfig(
            transducer = OfflineTransducerModelConfig(
                encoder = path("encoder-model.int8.onnx"),
                decoder = path("decoder.int8.onnx"),
                joiner = path("joiner.int8.onnx")
            ), tokens = path("vocab.txt"), modelType = "nemo_transducer"
        )
    }
    // The bundled graphs avoid an ARM64 crash in ONNX Runtime. See scripts/nano-graphs.py.
    val nano = SpeechModel("nano",
        "https://huggingface.co/Sporer/sherpa-onnx-cohere-transcribe-2.0-nano-int4/resolve/3091c248d38d4a3f4b139c8d08e51c542cc09525/",
        detectsLanguage = false,
        "ar de el en es fr it ja ko nl pl pt vi zh", listOf(
        ModelFile("encoder.onnx", 378953, "afad595f174797fba25b87d26755ea4b947dadb0f86126925c24e58b19e5380e", bundled = true),
        ModelFile("encoder.onnx.data", 375134208, "11578f6b291907a062353bdd0fdfb96d68bf12283b007d9638e5fbd0ae24d984"),
        ModelFile("decoder.onnx", 329228, "b039de8071e1bab0ca00e94a7e0abb5ee779eea68237029cbb452d26dcb25d58", bundled = true),
        ModelFile("decoder.onnx.data", 103862272, "d920308c540eda9bbd5b704ceb0abfc4bc89c8621c86903418baf24c3a786369"),
        ModelFile("tokens.txt", 207432, "21ab6cd6f8e45f78021764f2e904e66434ff3a82508463a7f0a218eada320899")
    )) { path, language ->
        OfflineModelConfig(
            cohereTranscribe = OfflineCohereTranscribeModelConfig(
                encoder = path("encoder.onnx"), decoder = path("decoder.onnx"), language = language
            ), tokens = path("tokens.txt")
        )
    }
    private val all = listOf(fluid, nano)

    private fun prefs(context: Context) = context.getSharedPreferences("dictation", Context.MODE_PRIVATE)
    fun selected(context: Context) = all.find { prefs(context).getBoolean(it.id, false) && it.directory(context).isDirectory }
    private fun select(context: Context, model: SpeechModel?) = prefs(context).edit().apply {
        for (item in all) putBoolean(item.id, item === model)
    }.apply()

    // Model mutations run on Main, one at a time.
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var job: Job? = null
    private var busy: SpeechModel? = null
    private var cleaned = false

    fun action(context: Context, op: String): JSONObject {
        val app = context.applicationContext
        if (!cleaned) {
            cleaned = true
            scope.launch(Dispatchers.IO) { for (model in all) model.clean(app) }
        }
        val model = if (op.endsWith("nano")) nano else fluid
        when (op.removeSuffix("-nano")) {
            "android" -> select(app, null)
            "fluid", "nano" -> if (busy !== model && model.directory(app).isDirectory) select(app, model)
            "cancel" -> if (busy === model && model.state == "downloading") job?.cancel()
            "download" -> if (job == null) start(app, model, install = true)
            "remove" -> if (job == null) start(app, model, install = false)
        }
        return fluid.status(app).put("engine", selected(app)?.id ?: "android")
            .put("nano", nano.status(app).put("canCancel", nano.state == "downloading"))
    }

    private fun start(app: Context, model: SpeechModel, install: Boolean) {
        model.state = if (install) "downloading" else "removing"
        model.progress = 0.0
        prefs(app).edit().putBoolean(model.id, false).apply()
        busy = model
        job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                withContext(Dispatchers.IO) { model.replace(app, install) }
                if (install) select(app, model)
                model.state = null
            } catch (_: CancellationException) {
                model.state = null
            } catch (_: Exception) {
                model.state = "error"
            } finally {
                busy = null
                job = null
            }
        }
        job?.start()
    }
}
