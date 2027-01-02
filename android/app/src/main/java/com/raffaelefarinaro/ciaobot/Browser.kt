package com.raffaelefarinaro.ciaobot

import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.ViewGroup.LayoutParams
import androidx.core.view.doOnLayout
import android.webkit.*
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.repeatOnLifecycle
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import kotlinx.coroutines.delay
import org.json.JSONObject

internal fun feedback(kind: String, sdk: Int): Int? = when (kind) {
    "success" -> if (sdk >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY
    "warning", "error" -> if (sdk >= 30) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS
    "send" -> if (sdk >= 34) HapticFeedbackConstants.GESTURE_END else HapticFeedbackConstants.KEYBOARD_PRESS
    "selection" -> HapticFeedbackConstants.CLOCK_TICK
    "tap" -> HapticFeedbackConstants.VIRTUAL_KEY
    else -> null
}

@Composable
internal fun Browser(activity: ComponentActivity, origin: String, destination: String, covered: Boolean,
            quick: QuickLaunch?, quickDone: () -> Unit, servers: () -> Unit) {
    var loading by remember { mutableStateOf(true) }
    var failed by remember { mutableStateOf(false) }
    var canBack by remember { mutableStateOf(false) }
    var drawerOpen by remember { mutableStateOf(false) }
    var integrated by remember { mutableStateOf(false) }
    val label = serverLabel(origin)
    val connected = Updates.connections[origin] ?: if (loading) "connecting" else "signedOut"
    val others = Updates.waiting.filterKeys { it != origin }.values.sum()
    val count = Servers.origins(activity).size
    var external by remember { mutableStateOf<Uri?>(null) }
    val hidden by rememberUpdatedState(covered)
    val view = remember { WebView(activity).apply {
        // WRAP_CONTENT makes Chromium resolve viewport-height units against zero.
        layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        WebViewCompat.setProfile(this, Servers.profile(activity, origin))
        setBackgroundColor(activity.getColor(R.color.ciao_background))
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowContentAccess = false
            allowFileAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // Route target=_blank through the same navigation policy.
            setSupportMultipleWindows(false)
        }
    } }
    val voice = remember { Voice(activity, view, origin) { !hidden && !failed } }
    LaunchedEffect(integrated, connected, others, count) {
        if (integrated && ServerAddress.matches(origin, view.url.orEmpty())) {
            val state = JSONObject().put("label", label).put("serverCount", count)
                .put("status", connected).put("othersNeedYou", others)
            view.evaluateJavascript("""
                if (location.origin === ${JSONObject.quote(origin)}) {
                  window.__ciaobotServer = $state;
                  window.dispatchEvent(new Event('ciaobot-native-server'));
                }
            """.trimIndent(), null)
        }
    }
    val uploads = remember { Uploads() }
    Downloads(view, origin, !covered && !failed)
    LaunchedEffect(quick) {
        if (quick == null) return@LaunchedEffect
        // An earlier failed load would otherwise block the tap even after the server is back.
        if (failed) {
            loading = true
            failed = false
            view.loadUrl(destination)
        }
        openQuickAction(view, origin, quick) {
            !hidden && !failed && !loading && activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        }
        quickDone()
    }
    // Login and logout are fetch requests in the PWA. Neither needs a page load.
    LaunchedEffect(view) {
        var previous = Servers.cookie(origin)
        activity.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                delay(2500)
                val current = Servers.cookie(origin)
                if (current != previous) {
                    previous = current
                    Servers.flush(origin)
                    Updates.refresh(activity)
                }
            }
        }
    }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { files ->
        uploads.complete(if (hidden) emptyList() else files)
    }
    LaunchedEffect(covered) {
        if (covered) {
            voice.stop()
            uploads.cancel()
            view.onPause()
        } else view.onResume()
    }
    DisposableEffect(view) {
        val lifecycle = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) {
                voice.pause()
                view.onPause()
                Servers.flush(origin)
            } else if (event == Lifecycle.Event.ON_RESUME && !hidden) {
                view.onResume()
                Updates.refresh(activity)
            }
        }
        activity.lifecycle.addObserver(lifecycle)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addWebMessageListener(view, "androidHome", setOf(origin)) { web, message, _, main, _ ->
                if (!main || !ServerAddress.matches(origin, web.url.orEmpty()) ||
                    message.type != androidx.webkit.WebMessageCompat.TYPE_STRING) return@addWebMessageListener
                val action = message.data.orEmpty()
                if (action == "integrated") integrated = true
                else if (action.startsWith("language:")) {
                    // This page is always the active server's, even behind the server list.
                    if (Language.report(activity, action.removePrefix("language:"))) Updates.languageChanged(activity)
                }
                else if (action == "drawerOpen" || action == "drawerClosed") drawerOpen = action == "drawerOpen"
                else if (!hidden && !failed && web.hasWindowFocus()) {
                    if (action == "switchServer") servers()
                    else feedback(action, Build.VERSION.SDK_INT)?.let { web.performHapticFeedback(it) }
                }
            }
            WebViewCompat.addDocumentStartJavaScript(view, """
                (() => {
                  if (window !== top) return;
                  const label = ${JSONObject.quote(label)};
                  let closeDrawer;
                  window.addEventListener('ciaobot-close-drawer', () => closeDrawer?.());
                  window.__ciaobotServer = { label, status: 'connecting', serverCount: $count };
                  window.ciaobotNative = Object.assign(window.ciaobotNative || {}, {
                    platform: 'android', haptic: kind => androidHome.postMessage(String(kind)),
                    setDrawerOpen: (open, close) => {
                      closeDrawer = close;
                      androidHome.postMessage(open ? 'drawerOpen' : 'drawerClosed');
                    },
                    serverLabel: async () => label,
                    switchServer: () => androidHome.postMessage('switchServer')
                  });
                  ((window.webkit ??= {}).messageHandlers ??= {}).ciaobotLanguage = {
                    postMessage: choice => androidHome.postMessage('language:' + choice)
                  };
                  const observer = new MutationObserver(() => {
                    if (document.querySelector('[data-native-home-switcher]')) {
                      observer.disconnect();
                      androidHome.postMessage('integrated');
                    }
                  });
                  observer.observe(document, {childList:true, subtree:true});
                })();
            """.trimIndent(), setOf(origin))
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(web: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                if (hidden || !web.hasWindowFocus() || !ServerAddress.matches(origin, web.url.orEmpty())) return false
                return uploads.start(callback, params) { picker.launch(it) }
            }
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest): Boolean {
                if (ServerAddress.matches(origin, request.url.toString())) return false
                if (!hidden && request.isForMainFrame && request.hasGesture() &&
                    request.url.scheme in listOf("https", "http")) external = request.url
                return true
            }

            override fun shouldInterceptRequest(web: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (ServerAddress.matches(origin, request.url.toString())) return null
                if (!request.isForMainFrame && request.url.scheme == "https") return null
                return WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(byteArrayOf()))
            }

            override fun onPageStarted(web: WebView, url: String, icon: Bitmap?) {
                uploads.cancel()
                voice.stop()
                loading = true
                integrated = false
                drawerOpen = false
                if (!ServerAddress.matches(origin, url)) {
                    web.stopLoading()
                    failed = true
                }
            }

            override fun doUpdateVisitedHistory(web: WebView, url: String?, reload: Boolean) {
                canBack = web.canGoBack()
            }

            override fun onPageFinished(web: WebView, url: String) {
                loading = false
                canBack = web.canGoBack()
                Servers.flush(origin)
                if (Servers.cookie(origin) != null) Updates.refresh(activity)
            }

            override fun onReceivedError(web: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) failed = true
            }

            override fun onReceivedHttpError(web: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (request.isForMainFrame && response.statusCode >= 500) failed = true
            }
        }
        view.doOnLayout { view.loadUrl(destination) }
        onDispose {
            activity.lifecycle.removeObserver(lifecycle)
            uploads.cancel()
            voice.destroy()
            view.stopLoading()
            view.webChromeClient = null
            view.webViewClient = WebViewClient()
            view.destroy()
        }
    }
    BackHandler(enabled = canBack && !covered) { failed = false; view.goBack() }
    // Registered last so the drawer takes precedence over WebView history, even at root.
    BackHandler(enabled = drawerOpen && !covered && !failed) {
        drawerOpen = false
        view.evaluateJavascript("""
            if (location.origin === ${JSONObject.quote(origin)}) {
              window.dispatchEvent(new Event('ciaobot-close-drawer'));
            }
        """.trimIndent(), null)
    }
    Column {
        if ((!integrated && !loading) || failed) {
            TextButton(servers, Modifier.align(Alignment.CenterHorizontally)) {
                Text("$label  ⌄", maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (loading && !failed) LinearProgressIndicator(Modifier.fillMaxWidth())
        Box(Modifier.fillMaxSize()) {
            AndroidView({ view }, Modifier.fillMaxSize())
            if (failed) Surface(Modifier.fillMaxSize()) {
                Column(Modifier.padding(24.dp), verticalArrangement = Arrangement.Center) {
                    Text(tr("Can’t load Ciaobot"), style = MaterialTheme.typography.headlineSmall)
                    Text(tr("Check your connection to {server}, then try again.", "server" to origin), Modifier.padding(vertical = 16.dp))
                    Button({ failed = false; view.loadUrl(destination) }) { Text(tr("Retry")) }
                }
            }
        }
    }
    external?.let { uri ->
        AlertDialog(onDismissRequest = { external = null }, title = { Text(tr("Open in browser?")) },
            text = { Text(uri.toString(), maxLines = 5, overflow = TextOverflow.Ellipsis) },
            confirmButton = { TextButton({
                external = null
                val _ = runCatching { activity.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)) }
            }) { Text(tr("Open")) } }, dismissButton = { TextButton({ external = null }) { Text(tr("Cancel")) } })
    }
}

private class Uploads {
    private var callback: ValueCallback<Array<Uri>>? = null
    private var multiple = false
    private var pending = false

    fun start(result: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams, open: (Array<String>) -> Unit): Boolean {
        if (pending) return false
        pending = true
        callback = result
        multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        val types = params.acceptTypes.filter { '/' in it }.ifEmpty { listOf("*/*") }
        try { open(types.toTypedArray()) } catch (_: android.content.ActivityNotFoundException) { complete(emptyList()) }
        return true
    }

    fun cancel() {
        pending = false
        callback?.onReceiveValue(null)
        callback = null
    }

    fun complete(files: List<Uri>) {
        pending = false
        val safe = files.filter { it.scheme == "content" }.take(if (multiple) 32 else 1)
        callback?.onReceiveValue(if (safe.isEmpty()) null else safe.toTypedArray())
        callback = null
    }
}
