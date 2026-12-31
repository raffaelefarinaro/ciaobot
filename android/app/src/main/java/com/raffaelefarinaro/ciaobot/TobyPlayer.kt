package com.raffaelefarinaro.ciaobot

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.PlaybackParams
import android.os.SystemClock
import java.io.File
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Future
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal fun useToby(locale: Locale, output: String?) =
    locale.language == "en" && (output == null || output == "phonon")

internal object TobyNative {
    val available by lazy {
        try {
            System.loadLibrary("ciao_toby")
            true
        } catch (_: UnsatisfiedLinkError) {
            false
        }
    }
    external fun load(path: ByteArray): Long
    external fun start(model: Long, text: ByteArray): Long
    external fun next(stream: Long, output: FloatArray): Int
    external fun stop(stream: Long)
    external fun free(model: Long)
}

// Rust needs ordinary, mmap-able files. The signed APK is the only source.
internal object TobyAssets {
    private fun matches(file: File, digest: String): Boolean {
        if (!file.isFile) return false
        val sha = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(65536)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                sha.update(buffer, 0, n)
            }
        }
        return sha.digest().joinToString("") { "%02x".format(it) } == digest
    }

    @Synchronized fun directory(context: Context): File {
        val root = File(context.noBackupFilesDir, "phonon")
        context.assets.open("toby.sha256").bufferedReader().forEachLine { line ->
            val (digest, name) = line.split(' ', limit = 2)
            val target = File(root, name)
            if (!matches(target, digest)) {
                val parent = requireNotNull(target.parentFile)
                parent.mkdirs()
                val staged = File(parent, "${target.name}.tmp")
                try {
                    context.assets.open("phonon/$name").use { input ->
                        staged.outputStream().use { input.copyTo(it, 65536) }
                    }
                    check(matches(staged, digest) && staged.renameTo(target))
                } finally {
                    staged.delete()
                }
            }
        }
        return root
    }
}

/** A single worker owns both native handles. Never free a stream under a running decoder. */
internal class TobyPlayer(private val context: Context) {
    private val worker = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
    private var playback: Future<*>? = null
    private var idle: Future<*>? = null
    private var model = 0L
    private val audioLock = Any()
    private var playing: AudioTrack? = null

    enum class Event { READY, END, FALLBACK, ERROR }

    fun speak(text: String, rate: Float, emit: (Event) -> Unit) {
        cancel()
        playback = worker.submit {
            var started = false
            try {
                check(TobyNative.available)
                if (model == 0L) {
                    val path = TobyAssets.directory(context).absolutePath
                    if (Thread.currentThread().isInterrupted) return@submit
                    model = TobyNative.load(path.toByteArray())
                    check(model != 0L)
                }
                if (Thread.currentThread().isInterrupted) return@submit
                val stream = TobyNative.start(model, text.toByteArray())
                check(stream != 0L)
                try {
                    play(stream, rate) {
                        started = true
                        emit(Event.READY)
                    }
                } finally {
                    TobyNative.stop(stream)
                }
                if (!Thread.currentThread().isInterrupted) emit(Event.END)
            } catch (_: InterruptedException) {
                // The caller already completed or replaced this request.
            } catch (_: Exception) {
                emit(if (started) Event.ERROR else Event.FALLBACK)
            } catch (_: UnsatisfiedLinkError) {
                emit(if (started) Event.ERROR else Event.FALLBACK)
            }
        }
    }

    private fun play(stream: Long, rate: Float, ready: () -> Unit) {
        val samples = FloatArray(1920) // 80 ms, 24 kHz mono
        val track = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(24000)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_FLOAT).build())
            .setBufferSizeInBytes(samples.size * Float.SIZE_BYTES * 4)
            .setTransferMode(AudioTrack.MODE_STREAM).build()
        try {
            var written = 0L
            var lastProgress = SystemClock.elapsedRealtime()
            fun waitForAudio() {
                check(SystemClock.elapsedRealtime() - lastProgress < 5000)
                Thread.sleep(10)
            }
            while (!Thread.currentThread().isInterrupted) {
                val n = TobyNative.next(stream, samples)
                check(n in 0..samples.size)
                if (n == 0) break
                var offset = 0
                while (offset < n) {
                    if (Thread.currentThread().isInterrupted) throw InterruptedException()
                    val count = track.write(samples, offset, n - offset, AudioTrack.WRITE_NON_BLOCKING)
                    check(count >= 0)
                    if (count == 0) {
                        waitForAudio()
                        continue
                    }
                    if (written == 0L) synchronized(audioLock) {
                        if (Thread.currentThread().isInterrupted) throw InterruptedException()
                        track.playbackParams = PlaybackParams().setSpeed(rate).setPitch(1f)
                        track.play()
                        playing = track
                        ready()
                    }
                    lastProgress = SystemClock.elapsedRealtime()
                    written += count
                    offset += count
                }
            }
            if (Thread.currentThread().isInterrupted) throw InterruptedException()
            check(written > 0)
            // An utterance shorter than the start threshold otherwise never drains.
            val padding = track.bufferSizeInFrames - written
            if (padding > 0) {
                val silence = FloatArray(padding.toInt())
                var sent = 0
                while (sent < silence.size) {
                    if (Thread.currentThread().isInterrupted) throw InterruptedException()
                    val n = track.write(silence, sent, silence.size - sent, AudioTrack.WRITE_NON_BLOCKING)
                    check(n >= 0)
                    if (n == 0) waitForAudio()
                    sent += n
                }
            }
            while (track.playbackHeadPosition.toLong() < written) waitForAudio()
        } finally {
            synchronized(audioLock) { playing = null }
            track.release()
        }
    }

    private fun cancel() {
        playback?.cancel(true)
        playback = null
        idle?.cancel(false)
        synchronized(audioLock) {
            playing?.apply { pause(); flush() }
        }
    }

    fun stop() {
        cancel()
        idle = worker.schedule(::unload, 30, TimeUnit.SECONDS)
    }

    private fun unload() {
        if (model != 0L) TobyNative.free(model)
        model = 0L
    }

    fun destroy() {
        cancel()
        worker.execute(::unload)
        worker.shutdown()
    }
}
