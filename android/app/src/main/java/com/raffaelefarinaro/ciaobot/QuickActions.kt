package com.raffaelefarinaro.ciaobot

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import android.widget.Toast
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

private const val QUICK = "quick"
private val quickActions = setOf("chat", "voice", "dictate")

/** One tap on a widget action. It expires, so a slow server cannot open the microphone later. */
internal class QuickLaunch(val action: String) {
    private val deadline = SystemClock.elapsedRealtime() + 15_000
    val remaining get() = deadline - SystemClock.elapsedRealtime()
}

internal fun quickIntent(context: Context, origin: String?, action: String): PendingIntent = PendingIntent.getActivity(
    context, 0, quickLaunchIntent(context, origin, action), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

/** Without a paired server it only opens the app. */
internal fun quickLaunchIntent(context: Context, origin: String?, action: String): Intent {
    val intent = Intent(context, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    if (origin == null || origin !in Servers.origins(context) || action !in quickActions) return intent
    return intent
        // Intent.filterEquals ignores extras. Keep each server and action distinct.
        .setAction("com.raffaelefarinaro.ciaobot.QUICK:$action:$origin")
        .putExtra("origin", origin).putExtra(QUICK, action)
}

/** Reopening the app from Recents redelivers its first intent. That is not a new tap. */
internal fun quickLaunch(intent: Intent): QuickLaunch? = intent.getStringExtra(QUICK)
    ?.takeIf { it in quickActions && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0 }
    ?.let(::QuickLaunch)

/**
 * Creates a chat and opens it inside the loaded PWA, which keeps unsent drafts,
 * then hands the action to its composer (`web/src/composables/useQuickActions.ts`).
 * Navigating elsewhere meanwhile cancels the launch.
 */
internal suspend fun openQuickAction(view: WebView, origin: String, launch: QuickLaunch, canAct: () -> Boolean) {
    // The app has no recording below Android 12 (`Voice.kt`). Say so before creating an empty chat.
    if (launch.action != "chat" && Build.VERSION.SDK_INT < 31) {
        Toast.makeText(view.context, tr("Voice and dictation require Android 12 or newer."), Toast.LENGTH_LONG).show()
        return
    }
    val finished = withTimeoutOrNull(launch.remaining) {
        val cookie = Servers.cookie(origin) ?: return@withTimeoutOrNull
        val here = "location.origin === ${JSONObject.quote(origin)} && !document.hidden"
        while (!canAct() || !view.check("$here && typeof window.__ciaobotOpenQuickChat === 'function'")) delay(100)
        val source = view.url
        val chat = try {
            withContext(Dispatchers.IO) {
                val api = ShareDelivery(origin, cookie)
                val projects = api.projects()
                (projects.firstOrNull { it.general } ?: projects.firstOrNull())?.let { api.create(it, "New Chat") }
            }
        } catch (_: java.io.IOException) {
            null
        } catch (_: org.json.JSONException) {
            null
        }
        if (chat == null) {
            Toast.makeText(view.context, tr("Couldn’t start a new chat. Try again."), Toast.LENGTH_LONG).show()
            return@withTimeoutOrNull
        }
        if (view.url != source || !canAct()) return@withTimeoutOrNull
        val target = "$origin/chat/$chat"
        view.check("(window.__ciaobotOpenQuickChat(${JSONObject.quote(chat)}), true)")
        var arrived = false
        while (canAct()) {
            if (view.url == target) arrived = true
            else if (arrived || view.url != source) return@withTimeoutOrNull
            view.requestFocus()
            val sent = view.check("""
                location.href === ${JSONObject.quote(target)} && !document.hidden && window.__ciaobotQuickActionsReady === true &&
                  (window.dispatchEvent(new CustomEvent('ciaobot-quick-action', {detail: {action: '${launch.action}'}})), true)
            """.trimIndent())
            if (sent) {
                if (launch.action == "chat") view.context.getSystemService(InputMethodManager::class.java)?.showSoftInput(view, 0)
                return@withTimeoutOrNull
            }
            delay(100)
        }
    }
    if (finished == null && canAct()) {
        Toast.makeText(view.context, tr("Ciaobot took too long to respond. Try again."), Toast.LENGTH_LONG).show()
    }
}

private suspend fun WebView.check(script: String): Boolean = suspendCancellableCoroutine { reply ->
    evaluateJavascript(script) { if (reply.isActive) reply.resume(it == "true") }
}
