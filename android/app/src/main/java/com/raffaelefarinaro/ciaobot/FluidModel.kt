package com.raffaelefarinaro.ciaobot

import android.content.Context
import com.k2fsa.sherpa.onnx.*
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

internal data class FluidFile(val name: String, val bytes: Long, val sha: String) {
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

internal object FluidModel {
    const val revision = "fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581"
    private const val url = "https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx/resolve/$revision/"
    private val files = listOf(
        FluidFile("encoder-model.int8.onnx", 955592, "07ad77459bd3bb165c2c53e978ed1dfd64c6e129b18af2ec5ee38343be1d4451"),
        FluidFile("encoder-model.int8.onnx.data", 745971712, "d2f8bfbb1fa399f207cde85aa3fabee0d67f6730cb31cbf31832c10de69f9c3c"),
        FluidFile("decoder.int8.onnx", 4797, "0bd3e225124a8a90373e500f62516270fd85fdf42237aa569489b232d21cac08"),
        FluidFile("decoder.int8.onnx.data", 47251456, "632c3cbf59d3e52d2f7f4dda3bf8e28c045f7a3bb3dbef0f44529ba63926efaa"),
        FluidFile("joiner.int8.onnx", 2754, "c0e995b659ed5e15fc0c38408ee56cd9a03e6d3329f304c32b9d5017c8cdd381"),
        FluidFile("joiner.int8.onnx.data", 6564352, "7473427ab99417fae8cf7025ba11507cb5dcc223194bae2f79064dde0936d0af"),
        FluidFile("vocab.txt", 93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d")
    )
    private val languages = "bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro sk sl es sv ru uk".split(" ")
    fun supports(language: String) = language == "auto" || language in languages
    fun directory(context: Context) = File(context.noBackupFilesDir, "fluid-$revision")
    private fun prefs(context: Context) = context.getSharedPreferences("dictation", Context.MODE_PRIVATE)
    fun selected(context: Context) = prefs(context).getBoolean("fluid", false) && directory(context).isDirectory

    // Model mutations run on Main. The lock keeps removal out of active native decodes.
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val lock = Mutex()
    private var job: Job? = null
    private var cleaned = false
    private var state: String? = null
    @Volatile private var progress = 0.0

    fun action(context: Context, op: String): JSONObject {
        val app = context.applicationContext
        val dir = directory(app)
        if (!cleaned) {
            cleaned = true
            scope.launch(Dispatchers.IO) {
                lock.withLock { File(dir.parentFile, "fluid.partial").deleteRecursively() }
            }
        }
        val pref = prefs(app)
        if (op == "cancel" && state == "downloading") job?.cancel()
        if (job == null) when (op) {
            "android", "fluid" -> pref.edit().putBoolean("fluid", op == "fluid" && dir.isDirectory).apply()
            "download", "remove" -> {
                val remove = op == "remove"
                progress = 0.0
                state = if (remove) "removing" else "downloading"
                pref.edit().putBoolean("fluid", false).apply()
                job = scope.launch(start = CoroutineStart.LAZY) {
                    try {
                        withContext(Dispatchers.IO) {
                            lock.withLock {
                                check(dir.deleteRecursively())
                                check(File(dir.parentFile, "fluid.partial").deleteRecursively())
                                if (!remove) install(dir)
                            }
                        }
                        if (!remove) pref.edit().putBoolean("fluid", true).apply()
                        state = null
                    } catch (_: CancellationException) {
                        state = null
                    } catch (_: Exception) {
                        state = "error"
                    } finally {
                        job = null
                    }
                }
                job?.start()
            }
        }
        return JSONObject().put("state", state ?: if (dir.isDirectory) "installed" else "absent")
            .put("engine", if (selected(app)) "fluid" else "android")
            .put("progress", progress).put("canRemove", dir.isDirectory)
    }

    private suspend fun install(dir: File) {
        val stage = File(dir.parentFile, "fluid.partial")
        val total = files.sumOf { it.bytes }
        val client = OkHttpClient.Builder().followSslRedirects(false).build()
        val task = currentCoroutineContext()
        try {
            check(stage.deleteRecursively() && stage.mkdirs() && stage.usableSpace > total)
            var done = 0L
            for (file in files) {
                task.ensureActive()
                val call = client.newCall(Request.Builder().url(url + file.name).build())
                call.execute().use { response ->
                    check(response.isSuccessful)
                    File(stage, file.name).outputStream().use { out ->
                        requireNotNull(response.body).byteStream().use { input ->
                            file.verify(input, out) {
                                task.ensureActive()
                                progress = (done + it).toDouble() / total
                            }
                        }
                    }
                }
                done += file.bytes
            }
            task.ensureActive()
            check(stage.renameTo(dir))
        } finally {
            stage.deleteRecursively()
        }
    }

    suspend fun use(context: Context, block: suspend (OfflineRecognizer) -> Unit) = lock.withLock {
        val dir = directory(context)
        for (file in files) {
            val task = currentCoroutineContext()
            File(dir, file.name).inputStream().use { file.verify(it) { task.ensureActive() } }
        }
        val config = OfflineRecognizerConfig(modelConfig = OfflineModelConfig(
            transducer = OfflineTransducerModelConfig(
                encoder = File(dir, "encoder-model.int8.onnx").path,
                decoder = File(dir, "decoder.int8.onnx").path,
                joiner = File(dir, "joiner.int8.onnx").path
            ), tokens = File(dir, "vocab.txt").path, modelType = "nemo_transducer", numThreads = 3
        ))
        val model = OfflineRecognizer(null, config)
        try { block(model) } finally { model.release() }
    }

    fun decode(model: OfflineRecognizer, samples: FloatArray): String {
        val stream = model.createStream()
        return try {
            stream.acceptWaveform(samples, 16000)
            model.decode(stream)
            model.getResult(stream).text.trim()
        } finally { stream.release() }
    }
}
