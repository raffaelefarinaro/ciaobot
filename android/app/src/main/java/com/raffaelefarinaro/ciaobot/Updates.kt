package com.raffaelefarinaro.ciaobot

import android.Manifest
import android.app.Application
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.work.*
import okhttp3.*
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

private const val CHANNEL = "chat-results"
private const val PERIODIC = "ciaobot.catchup"
private const val ONCE = "ciaobot.refresh"
private const val MAX_RESPONSE = 4L * 1024 * 1024
private val client = OkHttpClient.Builder()
    .followRedirects(false).followSslRedirects(false)
    .callTimeout(15, TimeUnit.SECONDS).pingInterval(30, TimeUnit.SECONDS).build()

internal fun validOrigin(origin: String) = ServerAddress.parse(origin, scanned = true) == origin

internal fun updateIntent(context: Context, origin: String?, path: String): PendingIntent {
    val intent = Intent(context, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    // Intent.filterEquals ignores extras. Keep destinations distinct even on API 28.
    if (origin != null && validOrigin(origin) && origin in Servers.origins(context) && validWidgetPath(path)) {
        intent.action = "com.raffaelefarinaro.ciaobot.OPEN:$origin$path"
        intent.putExtra("origin", origin).putExtra("path", path)
    }
    return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
}

object Updates {
    internal val connections = androidx.compose.runtime.mutableStateMapOf<String, String>()
    internal val waiting = androidx.compose.runtime.mutableStateMapOf<String, Int>()
    private var events: ForegroundEvents? = null

    @Synchronized
    fun start(context: Context) {
        val app = context.applicationContext as Application
        if (events == null) {
            events = ForegroundEvents(app).also { app.registerActivityLifecycleCallbacks(it) }
        }
        createChannel(app)
        val request = PeriodicWorkRequest.Builder(UpdateWorker::class.java, 15, TimeUnit.MINUTES)
            .setInitialDelay(15, TimeUnit.MINUTES).build()
        // Runs offline too: widgets must stop showing yesterday's usage or a finished agent as working.
        WorkManager.getInstance(app).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.UPDATE, request)
        if (context is MainActivity && context.lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)) {
            events?.onActivityStarted(context)
        }
    }

    /** Creating an existing channel again only renames it. */
    private fun createChannel(context: Context) =
        requireNotNull(context.getSystemService(NotificationManager::class.java)).createNotificationChannel(
            NotificationChannel(CHANNEL, tr("Chat results"), NotificationManager.IMPORTANCE_DEFAULT)
        )

    fun languageChanged(context: Context) {
        createChannel(context)
        refresh(context)
    }

    fun refreshWidget(context: Context, id: Int) {
        if (id <= 0) return
        val request = OneTimeWorkRequest.Builder(UpdateWorker::class.java)
            .setInputData(workDataOf("widget" to id)).build()
        WorkManager.getInstance(context).enqueueUniqueWork("$ONCE.$id", ExistingWorkPolicy.KEEP, request)
    }

    fun refresh(context: Context) {
        events?.sync()
        // Also run offline so signing out or removing a server clears launcher content.
        val request = OneTimeWorkRequest.Builder(UpdateWorker::class.java).build()
        WorkManager.getInstance(context).enqueueUniqueWork(ONCE, ExistingWorkPolicy.REPLACE, request)
    }
}

// The socket only invalidates the REST snapshot. Both delivery paths therefore
// use the same read state, validated IDs and per-server notification keys.
private class ForegroundEvents(val app: Application) : Application.ActivityLifecycleCallbacks {
    private val main = Handler(Looper.getMainLooper())
    private val streams = mutableMapOf<String, WebSocket>()
    private var visible: Activity? = null
    private val interrupted = mutableSetOf<String>()
    private val reload = Runnable { Updates.refresh(app) }

    private fun scheduleReload() {
        main.removeCallbacks(reload)
        main.postDelayed(reload, 500)
    }

    fun sync() {
        main.post {
            val wanted = if (visible == null) emptyMap() else Servers.origins(app)
                .filter(::validOrigin).associateWith { Servers.cookie(it) }.filterValues { !it.isNullOrBlank() }
            for ((origin, socket) in streams.toMap()) {
                if (wanted[origin] != socket.request().header("Cookie")) {
                    streams.remove(origin)
                    Updates.connections.remove(origin)
                    socket.cancel()
                }
            }
            for ((origin, cookie) in wanted) {
                if (origin in streams || cookie == null) continue
                val request = Request.Builder().url("$origin/ws/events")
                    .header("Origin", origin).header("Cookie", cookie).build()
                Updates.connections[origin] = "connecting"
                streams[origin] = client.newWebSocket(request, object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        main.post {
                            if (streams[origin] === webSocket) {
                                Updates.connections[origin] = "live"
                                // Events missed during a disconnect are not replayed by the socket.
                                if (interrupted.remove(origin)) scheduleReload()
                            }
                        }
                    }
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        if (text.length > 512 * 1024) return
                        val event = runCatching { JSONObject(text) }.getOrNull() ?: return
                        when (event.optString("type")) {
                            "chat_result_ready" -> if (event.optBoolean("memory_pass") || event.optBoolean("quiet_loop_run")) return
                            "chat_read", "tasks_changed", "chat_streaming_done", "chat_streaming_started" -> Unit
                            else -> return
                        }
                        main.post {
                            if (streams[origin] === webSocket) scheduleReload()
                        }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(1000, null)
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = ended(webSocket, true)
                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                        ended(webSocket, response?.code != 401 && response?.code != 403)

                    private fun ended(socket: WebSocket, retry: Boolean) {
                        main.post {
                            if (streams.remove(origin, socket)) {
                                Updates.connections[origin] = if (retry) "offline" else "signedOut"
                                if (retry) {
                                    interrupted.add(origin)
                                    main.postDelayed({ sync() }, 30_000)
                                }
                            }
                        }
                    }
                })
            }
        }
    }

    override fun onActivityStarted(activity: Activity) {
        if (activity is MainActivity) {
            visible = activity
            Updates.refresh(app)
        }
    }
    override fun onActivityStopped(activity: Activity) {
        if (visible === activity) {
            visible = null
            sync()
        }
    }
    override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
}

internal class SignedOut : IOException()
internal class Refused(val code: Int) : IOException() {
    val removed get() = code == 403 || code == 404
}

class UpdateWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    private val app = applicationContext
    private val seen = app.getSharedPreferences("chat-attention", Context.MODE_PRIVATE)
    private val notifications = requireNotNull(app.getSystemService(NotificationManager::class.java))
    @Volatile private var call: Call? = null

    override fun onStopped() { call?.cancel() }

    override fun doWork(): Result {
        val id = inputData.getInt("widget", 0)
        val target = if (id == 0) null else Widgets.target(app, id) ?: return Result.success()
        return synchronized(UpdateWorker::class.java) { refresh(target) }
    }

    private fun refresh(target: Widgets.Target?): Result {
        val origins = Servers.origins(app).filter(::validOrigin).toSet()
        val active = Servers.active(app)?.takeIf { it in origins }
        if (target == null) {
            for (old in seen.all.keys - origins) clear(old)
            Widgets.noServer(app)
        } else if (Widgets.target(app, target.id) != target) return Result.success()
        for (origin in origins.sortedBy { it != active }) {
            if (target != null && origin != target.origin) continue
            if (isStopped) break
            val cookie = Servers.cookie(origin)
            val session = WidgetSession.from(origin, cookie)
            try {
                if (cookie == null || session == null) throw SignedOut()
                Widgets.begin(app, session, target)
                fun get(path: String): String {
                    if (isStopped || !session.current()) throw IOException()
                    val request = Request.Builder().url(origin + path).header("Cookie", cookie).build()
                    val current = client.newCall(request)
                    call = current
                    current.execute().use { response ->
                        if (isStopped || !session.current()) throw IOException()
                        if (response.code == 401 || response.code == 403) throw SignedOut()
                        if (!response.isSuccessful) throw Refused(response.code)
                        val source = response.body?.source() ?: throw IOException()
                        if (source.request(MAX_RESPONSE + 1)) throw IOException()
                        val data = source.readUtf8()
                        if (isStopped || origin !in Servers.origins(app) || Servers.cookie(origin) != cookie) throw IOException()
                        return data
                    }
                }
                var chats = emptyList<ChatRow>()
                var feedRemoved = false
                val feed = if (target?.chat == false) null else try {
                    JSONObject(get("/api/menubar-chats?limit=50&widget=1")).also { chats = parseChats(it) }
                } catch (e: SignedOut) {
                    throw e
                } catch (e: Exception) {
                    // A failed chat endpoint must not block a valid task board.
                    if (isStopped || !session.current()) throw e
                    feedRemoved = e is Refused && e.removed
                    null
                }
                if (isStopped || !session.current()) throw IOException()
                if (feed != null && target == null) deliver(origin, chats)
                Widgets.update(app, session, feed, chats, target, feedRemoved, { isStopped || !session.current() }, ::get)
            } catch (_: SignedOut) {
                if (Servers.cookie(origin) == cookie) {
                    clear(origin)
                    Widgets.signedOut(app, origin)
                }
            } catch (_: Exception) {
                // Never discard deduplication state because a server is offline.
                if (!isStopped && session?.current() == true) Widgets.offline(app, session, target)
            } finally {
                // A login can change after the HTTP read, including during rendering. Never
                // relabel an in-flight answer with a new cookie or leave its rows on screen.
                val current = Servers.cookie(origin)
                if (current != cookie) {
                    clear(origin)
                    val next = WidgetSession.from(origin, current)
                    if (next == null) Widgets.signedOut(app, origin) else Widgets.begin(app, next, null)
                }
            }
        }
        return Result.success()
    }

    private fun clear(origin: String) {
        Widgets.forget(app, origin)
        Handler(Looper.getMainLooper()).post { Updates.waiting.remove(origin) }
        for (key in seen.getStringSet(origin, emptySet()).orEmpty()) notifications.cancel("$origin/${key.substringBefore('/')}", 1)
        seen.edit().remove(origin).apply()
    }

    private fun deliver(origin: String, chats: List<ChatRow>) {
        val count = chats.count { it.needsInput }
        Handler(Looper.getMainLooper()).post { Updates.waiting[origin] = count }
        val previous = seen.getStringSet(origin, emptySet()).orEmpty()
        val current = chats.filter { it.attention }.associateBy { it.id }
        for (key in previous) {
            val id = key.substringBefore('/')
            if (id !in current) notifications.cancel("$origin/$id", 1)
        }
        val delivered = mutableSetOf<String>()
        for (chat in current.values) {
            if (chat.key !in previous) {
                if (Build.VERSION.SDK_INT >= 33 && app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) continue
                if (!notifications.areNotificationsEnabled() || notifications.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) continue
                val notification = Notification.Builder(app, CHANNEL)
                    .setSmallIcon(android.R.drawable.stat_notify_chat)
                    .setContentTitle(chat.title)
                    .setSubText(chat.workspace.ifEmpty { origin.substringAfter("://") })
                    .setContentText(if (chat.needsInput) tr("Ciaobot is waiting for your answer.") else tr("New result."))
                    .setContentIntent(updateIntent(app, origin, "/chat/${chat.id}"))
                    .setVisibility(Notification.VISIBILITY_PRIVATE).setAutoCancel(true).build()
                notifications.notify("$origin/${chat.id}", 1, notification)
            }
            delivered += chat.key
        }
        seen.edit().putStringSet(origin, delivered).apply()
    }
}
