package com.raffaelefarinaro.ciaobot

import android.net.Uri
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

private val downloadClient = OkHttpClient.Builder().followRedirects(false)
    .followSslRedirects(false).callTimeout(2, TimeUnit.MINUTES).build()

internal fun downloadName(origin: String, address: String): String? {
    if (!ServerAddress.matches(origin, address)) return null
    val url = address.toHttpUrlOrNull() ?: return null
    if (url.encodedPath != "/api/workspace-binary" || url.fragment != null || url.querySize != 2 ||
        url.queryParameter("download") != "1") return null
    val name = url.queryParameter("path")?.substringAfterLast('/') ?: return null
    return name.takeIf { it.length in 1..200 && it != "." && it != ".." &&
        it.none { c -> c.isISOControl() || c == '\\' || c.category == CharCategory.FORMAT } }
}

private class Download(val url: String, val page: String, val cookie: String)

@Composable
internal fun Downloads(view: WebView, origin: String, enabled: Boolean) {
    val scope = rememberCoroutineScope()
    val context = view.context
    var pending by remember { mutableStateOf<Download?>(null) }
    var busy by remember { mutableStateOf(false) }
    fun message(text: String) = Toast.makeText(context, text, Toast.LENGTH_LONG).show()
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { uri: Uri? ->
        val item = pending
        pending = null
        if (uri != null && uri.scheme == "content" && item != null && enabled &&
            view.url == item.page && Servers.cookie(origin) == item.cookie) {
            busy = true
            scope.launch {
                try {
                    withContext(Dispatchers.IO) {
                        val request = Request.Builder().url(item.url).header("Cookie", item.cookie).build()
                        downloadClient.newCall(request).execute().use { response ->
                            check(response.code == 200 && Servers.cookie(origin) == item.cookie)
                            val input = requireNotNull(response.body).byteStream()
                            requireNotNull(context.contentResolver.openOutputStream(uri)).use { output ->
                                val buffer = ByteArray(65536)
                                while (true) {
                                    ensureActive()
                                    val count = input.read(buffer)
                                    if (count < 0) break
                                    output.write(buffer, 0, count)
                                }
                            }
                        }
                    }
                    message(tr("File saved"))
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    message(tr("Download failed. The saved file may be incomplete."))
                } finally {
                    busy = false
                }
            }
        }
    }
    val allowed by rememberUpdatedState(enabled)
    DisposableEffect(view) {
        view.setDownloadListener { url, _, _, _, _ ->
            if (!allowed || !view.hasWindowFocus() || pending != null || busy) return@setDownloadListener
            val name = downloadName(origin, url)
            val cookie = Servers.cookie(origin)
            val page = view.url.orEmpty()
            if (name == null || cookie == null || !ServerAddress.matches(origin, page)) {
                message(tr("Open this download in your browser."))
            } else {
                pending = Download(url, page, cookie)
                try { save.launch(name) } catch (_: android.content.ActivityNotFoundException) {
                    pending = null
                    message(tr("No file picker is available."))
                }
            }
        }
        onDispose { view.setDownloadListener(null) }
    }
}
