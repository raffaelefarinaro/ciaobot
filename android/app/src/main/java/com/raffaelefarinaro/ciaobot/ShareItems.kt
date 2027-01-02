package com.raffaelefarinaro.ciaobot

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import java.io.File
import java.io.InputStream
import java.io.OutputStream

private const val MAX_ITEMS = 10
private const val MIB = 1024 * 1024
private const val TOTAL_BYTES = 100 * MIB
internal const val MAX_TEXT = 100_000

internal data class ShareItem(
    val name: String,
    val upload: ShareUpload? = null,
    val preview: Bitmap? = null,
    val problem: String? = null,
)

internal data class ShareDraft(val text: String, val items: List<ShareItem>)

@Suppress("DEPRECATION") // Inspect the actual container, including malformed or mixed lists on API 28.
internal fun readShare(context: Context, intent: Intent, directory: File): ShareDraft {
    require(intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE)
    val text = linkedSetOf<String>()
    val streams = mutableListOf<Any?>()
    fun addText(value: Any?) {
        if (value == null) return
        require(value is CharSequence)
        value.toString().trim().takeIf { it.isNotEmpty() }?.let { text.add(it) }
    }
    addText(intent.getStringExtra(Intent.EXTRA_SUBJECT))
    val extra = intent.extras?.get(Intent.EXTRA_TEXT)
    if (extra is List<*>) extra.forEach(::addText) else addText(extra)
    if (intent.hasExtra(Intent.EXTRA_STREAM)) {
        val raw = intent.extras?.get(Intent.EXTRA_STREAM)
        if (raw is List<*>) streams.addAll(raw) else streams.add(raw)
    }
    // Android mirrors the extras into ClipData. Some senders supply only ClipData.
    intent.clipData?.let { clip ->
        for (i in 0 until clip.itemCount) {
            val item = clip.getItemAt(i)
            addText(item.text)
            item.uri?.let {
                if (it.scheme == "https" || it.scheme == "http") addText(it.toString())
                else if (it !in streams) streams.add(it)
            }
        }
    }
    val message = text.joinToString("\n\n")
    require(message.length <= MAX_TEXT)
    val budget = ShareBudget()
    val items = streams.take(MAX_ITEMS).mapIndexed { index, value ->
        var name = tr("File {n}", "n" to index + 1)
        try {
            val uri = value as? Uri ?: throw ShareProblem(tr("Invalid attachment."))
            require(uri.scheme == "content" && !uri.authority.isNullOrBlank())
            val provider = context.packageManager.resolveContentProvider(uri.authority!!, 0)
            require(provider?.applicationInfo?.uid != context.applicationInfo.uid)
            val resolver = context.contentResolver
            val column = OpenableColumns.DISPLAY_NAME
            resolver.query(uri, arrayOf(column), null, null, null)?.use {
                if (it.moveToFirst()) {
                    val pos = it.getColumnIndex(column)
                    if (pos >= 0) name = shareName(it.getString(pos).orEmpty()).ifBlank { name }
                }
            }
            val mime = resolver.getType(uri)
                ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.').lowercase())
                ?: intent.type ?: "application/octet-stream"
            budget.snapshot(directory, { resolver.openInputStream(uri)!! }) { file ->
                if (mime.startsWith("image/")) prepareImage(file, name)
                else ShareItem(name, ShareUpload(name, "application/octet-stream", file))
            }
        } catch (e: Exception) {
            ShareItem(name, problem = (e as? ShareProblem)?.explanation ?: tr("Couldn’t read this attachment."))
        }
    }.toMutableList()
    if (streams.size > MAX_ITEMS) {
        items += ShareItem(tr("{n} additional files", "n" to streams.size - MAX_ITEMS), problem = tr("Share up to {n} files at once.", "n" to MAX_ITEMS))
    }
    return ShareDraft(message, items)
}

internal class ShareBudget(private var remaining: Int = TOTAL_BYTES) {
    fun snapshot(directory: File, open: () -> InputStream, prepare: (File) -> ShareItem): ShareItem {
        if (remaining <= 0) throw ShareProblem(tr("Share exceeds 100 MB."))
        val file = File.createTempFile("item", null, directory)
        try {
            open().use { input ->
                file.outputStream().use { output -> copyShare(input, output, minOf(remaining, 50 * MIB)) }
            }
            val originalSize = file.length()
            val item = prepare(file)
            // Re-encoding a compact image as JPEG can increase its size.
            val cost = maxOf(originalSize, file.length())
            if (cost > remaining) throw ShareProblem(tr("Share exceeds 100 MB."))
            remaining -= cost.toInt()
            return item
        } catch (e: Exception) {
            file.delete()
            throw e
        }
    }
}

internal fun shareName(raw: String): String = raw.substringAfterLast('/').substringAfterLast('\\')
    .replace(Regex("[\\p{Cc}\\p{Cf}\"\\p{Zl}\\p{Zp}]"), "_").trim().takeLast(160)

internal fun copyShare(input: InputStream, output: OutputStream, limit: Int = 50 * MIB) {
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var remaining = limit
    while (true) {
        val size = input.read(buffer)
        if (size < 0) break
        if (size > remaining) throw ShareProblem(if (limit < 50 * MIB) tr("Share exceeds 100 MB.") else tr("File exceeds 50 MB."))
        output.write(buffer, 0, size)
        remaining -= size
    }
    if (remaining == limit) throw ShareProblem(tr("File is empty."))
}

private fun prepareImage(file: File, name: String): ShareItem {
    var mime = ""
    fun decode(edge: Int): Bitmap =
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(file)) { decoder, info, _ ->
            mime = info.mimeType
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val (w, h) = info.size.run { width to height }
            val ratio = maxOf(w, h).toDouble() / edge
            if (ratio > 1) decoder.setTargetSize(maxOf(1, (w / ratio).toInt()), maxOf(1, (h / ratio).toInt()))
        }
    val thumbnail = decode(160)
    val extensions = mapOf("image/jpeg" to "jpg", "image/png" to "png", "image/webp" to "webp", "image/gif" to "gif")
    if (file.length() > 10 * MIB || mime !in extensions) {
        val image = decode(2048)
        try {
            file.outputStream().use { check(image.compress(Bitmap.CompressFormat.JPEG, 85, it)) }
        } finally {
            image.recycle()
        }
        if (file.length() > 10 * MIB) throw ShareProblem(tr("Image exceeds 10 MB."))
        mime = "image/jpeg"
    }
    val filename = name.substringBeforeLast('.').ifBlank { "Image" } + "." + extensions.getValue(mime)
    return ShareItem(filename, ShareUpload(filename, mime, file), thumbnail)
}
