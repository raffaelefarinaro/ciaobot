package com.raffaelefarinaro.ciaobot

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlin.math.abs

/** The peak under which a read counts as quiet. It follows the loudest read so far, because microphone
 *  levels differ and a fixed limit drops a soft voice or cuts it mid-word. */
internal fun quietBelow(loudest: Int) = (loudest / 10).coerceIn(20, 500)

/** Keep recording while the preceding phrase decodes. No audio is written to disk. */
internal class SpeechModelCapture(val model: SpeechModel, private val language: String, private val take: VoiceTake) {
    @Volatile private var finishing = false
    private var recording: AudioRecord? = null
    @Volatile var overloaded = false
        private set
    @Synchronized fun finish() {
        finishing = true
        val _ = runCatching { recording?.stop() }
    }
    @Synchronized private fun release(mic: AudioRecord) {
        recording = null
        mic.release()
    }

    @SuppressLint("MissingPermission") // Voice confirms the request and obtains RECORD_AUDIO first.
    suspend fun run(context: Context, ready: () -> Unit, level: (Int) -> Unit): String {
        model.use(context, language) { recognizer ->
            coroutineScope {
                val chunks = Channel<FloatArray>(4)
                launch(Dispatchers.IO) {
                    val mic = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, 16000,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                        maxOf(32000, AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO,
                            AudioFormat.ENCODING_PCM_16BIT)))
                    var tail: FloatArray? = null
                    try {
                        withContext(Dispatchers.Main.immediate) {
                            ensureActive()
                            if (!finishing) {
                                mic.startRecording()
                                recording = mic
                                check(mic.recordingState == AudioRecord.RECORDSTATE_RECORDING)
                                ready()
                            }
                        }
                        val frame = ShortArray(1600)
                        val buffer = FloatArray(16000 * 20)
                        var size = 0
                        var quiet = 0
                        var loudest = 0
                        while (isActive && !finishing) {
                            val n = mic.read(frame, 0, minOf(frame.size, buffer.size - size))
                            if (n <= 0 && finishing) break
                            check(n > 0)
                            var peak = 0
                            for (i in 0 until n) {
                                peak = maxOf(peak, abs(frame[i].toInt()))
                                buffer[size++] = frame[i] / 32768f
                            }
                            level(peak)
                            loudest = maxOf(loudest, peak)
                            quiet = if (peak < quietBelow(loudest)) quiet + n else 0
                            if (size == buffer.size || (size >= 64000 && quiet >= 6400)) {
                                if (quiet < size && !chunks.trySend(buffer.copyOf(size)).isSuccess) {
                                    overloaded = true
                                    break
                                }
                                size = 0
                                quiet = 0
                            }
                        }
                        if (size > quiet) tail = buffer.copyOf(size)
                    } finally {
                        release(mic)
                    }
                    tail?.let { chunks.send(it) }
                    chunks.close()
                }
                for (chunk in chunks) {
                    ensureActive()
                    var text = SpeechModel.decode(recognizer, chunk)
                    // Nano can miss one short word, such as "Sì", when a few seconds of silence follow it.
                    if (text.isEmpty() && model === SpeechModels.nano) SpeechModel.withoutSilence(chunk)?.let {
                        ensureActive()
                        text = SpeechModel.decode(recognizer, it)
                    }
                    take.segment(text)
                }
            }
        }
        return take.text
    }
}
