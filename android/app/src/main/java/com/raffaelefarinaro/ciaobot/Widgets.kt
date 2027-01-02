package com.raffaelefarinaro.ciaobot

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.appwidget.AppWidgetProviderInfo
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.util.SizeF
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

abstract class CiaobotWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        Updates.start(context)
        Updates.refresh(context)
    }

    // Each size has its own rows, so a resize needs a new drawing.
    override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) =
        Updates.refresh(context)

    override fun onDeleted(context: Context, ids: IntArray) = WidgetChoices.remove(context, ids)
}

abstract class ListWidget : CiaobotWidget() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        when (intent.action) {
            REFRESH -> Updates.refreshWidget(context, id)
            EXPIRE -> Widgets.expire(context, id)
            else -> super.onReceive(context, intent)
        }
    }

    override fun onDeleted(context: Context, ids: IntArray) {
        super.onDeleted(context, ids)
        for (id in ids) Widgets.removeList(context, id)
    }

    companion object {
        const val REFRESH = "com.raffaelefarinaro.ciaobot.REFRESH_LIST"
        const val EXPIRE = "com.raffaelefarinaro.ciaobot.EXPIRE_LIST"

        fun intent(context: Context, provider: Class<out CiaobotWidget>, id: Int, action: String) =
            PendingIntent.getBroadcast(context, id, Intent(context, provider).setAction(action)
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
}

class ChatsWidget : ListWidget()
class TasksWidget : ListWidget()
class UsageWidget : CiaobotWidget()
class QuickActionsWidget : CiaobotWidget()

class RemainingWidget : CiaobotWidget() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != CHANGED) return super.onReceive(context, intent)
        // The saved readings are redrawn first: a new read can take a while or fail.
        Widgets.redrawRemaining(context)
        Updates.refresh(context)
    }

    companion object {
        private const val CHANGED = "com.raffaelefarinaro.ciaobot.READINGS_CHANGED"

        fun changed(context: Context): PendingIntent = PendingIntent.getBroadcast(context, 0,
            Intent(context, RemainingWidget::class.java).setAction(CHANGED),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
}

internal object Widgets {
    private val chatWidget = ChatsWidget::class.java
    private val taskWidget = TasksWidget::class.java
    private val usageWidget = UsageWidget::class.java
    private val quickActions = QuickActionsWidget::class.java
    private val remainingWidget = RemainingWidget::class.java

    private data class Placed(val id: Int, val choice: WidgetChoice)

    /** The placed widgets showing [origin]. With null, those without a server to show. */
    private fun placed(context: Context, origin: String?, provider: Class<out CiaobotWidget>): List<Placed> {
        val paired = Servers.origins(context)
        val active = Servers.active(context)
        return AppWidgetManager.getInstance(context).getAppWidgetIds(ComponentName(context, provider))
            .map { Placed(it, WidgetChoices.get(context, it)) }.filter { it.choice.origin(paired, active) == origin }
    }

    /** Widgets whose chosen server was forgotten, or that follow the app while no server is open. */
    fun noServer(context: Context) {
        val paired = Servers.origins(context)
        val saved = cache(context)
        val edit = saved.edit()
        for (key in saved.all.keys) {
            val origin = key.substringAfter(':', "")
            // Old server-wide feeds have no session binding; never adopt them into a new login.
            if (origin !in paired || key.startsWith("time:") || key.startsWith("feed:")) edit.remove(key)
        }
        edit.apply()
        val titles = mapOf(chatWidget to tr("Chats"), taskWidget to tr("Tasks"), usageWidget to tr("Usage"),
            remainingWidget to tr("Usage remaining"), quickActions to tr("Quick Actions"))
        for ((provider, title) in titles) render(context, null, provider) { choice ->
            when {
                choice.server != null -> problem(title, tr("Choose a server"), tr("Forgotten server"))
                paired.isNotEmpty() -> problem(title, tr("Choose a server"), tr("Open Ciaobot to connect."))
                provider == quickActions -> quickActions()
                else -> problem(title, tr("Add a server"), tr("Open Ciaobot to connect."))
            }
        }
    }

    fun signedOut(context: Context, origin: String) {
        forget(context, origin)
        val detail = tr("Sign in to {server} in Ciaobot.", "server" to serverLabel(origin))
        render(context, origin, chatWidget) { problem(tr("Chats"), tr("Signed out"), detail) }
        render(context, origin, taskWidget) { problem(tr("Tasks"), tr("Sign in to see tasks"), detail) }
        render(context, origin, usageWidget) { problem(tr("Usage"), tr("Sign in to see usage"), detail) }
        remaining(context, origin, emptyList()) { problem(tr("Usage remaining"), tr("Sign in to see usage"), detail) }
        render(context, origin, quickActions) { quickActions() }
    }

    private fun key(id: Int, origin: String) = "list$id:$origin"

    @Synchronized
    fun removeList(context: Context, id: Int) {
        val saved = cache(context)
        saved.edit().apply { saved.all.keys.filter { it.startsWith("list$id:") }.forEach { remove(it) } }.apply()
    }

    data class Target(val id: Int, val origin: String, val chat: Boolean, val choice: WidgetChoice)

    fun target(context: Context, id: Int): Target? {
        val provider = AppWidgetManager.getInstance(context).getAppWidgetInfo(id)?.provider ?: return null
        val chat = provider == ComponentName(context, chatWidget)
        if (!chat && provider != ComponentName(context, taskWidget)) return null
        val choice = WidgetChoices.get(context, id)
        val origin = choice.origin(Servers.origins(context), Servers.active(context)) ?: return null
        return Target(id, origin, chat, choice)
    }

    private fun saved(context: Context, target: Target, session: WidgetSession?) = ListSnapshot.decode(
        cache(context).getString(key(target.id, target.origin), null), target.chat, target.choice.workspace, session)

    /** Clear old launcher content before waiting for the network, even on a single-widget refresh. */
    @Synchronized
    fun begin(context: Context, session: WidgetSession, only: Target?) {
        if (!session.current()) return
        for (provider in listOf(chatWidget, taskWidget)) {
            for ((id, choice) in placed(context, session.origin, provider)) {
                val target = Target(id, session.origin, provider == chatWidget, choice)
                val snapshot = saved(context, target, session)
                if (snapshot == null) cache(context).edit().remove(key(id, session.origin)).apply()
                if (target == only || snapshot == null) show(context, target, snapshot, session, checking = target == only)
            }
        }
    }

    @Synchronized
    fun expire(context: Context, id: Int) {
        val target = target(context, id) ?: return
        val session = WidgetSession.from(target.origin, Servers.cookie(target.origin))
        val prefs = cache(context)
        val key = key(id, target.origin)
        if (!prefs.contains(key)) return // Already signed out or removed.
        val snapshot = saved(context, target, session)
        if (snapshot == null) {
            prefs.edit().remove(key).apply()
            show(context, target, null, null)
        } else if (!snapshot.failed && !fresh(snapshot.updated, Instant.now())) show(context, target, snapshot, session)
    }

    private fun show(context: Context, target: Target, snapshot: ListSnapshot?, session: WidgetSession?,
                     checking: Boolean = false, arrivals: Set<String> = emptySet()) {
        val provider = if (target.chat) chatWidget else taskWidget
        render(context, target.origin, provider, { it == target.choice }, target.id, checking, arrivals,
            privateSession = if (snapshot != null) requireNotNull(session) else null) {
            when {
                snapshot == null -> unavailable(target.chat)
                snapshot.board != null -> tasks(snapshot.board, snapshot.color, requireNotNull(snapshot.workspace),
                    snapshot.updated, !snapshot.failed, Instant.now())
                else -> chats(snapshot.chats, snapshot.attention, snapshot.updated, !snapshot.failed, Instant.now())
            }
        }
    }

    /** Save and paint together. A delayed alarm may never replace a newer answer or a signed-out card. */
    @Synchronized
    private fun publish(context: Context, session: WidgetSession, chat: Boolean, answer: ListSnapshot?,
                        only: Target? = null, workspace: String? = null,
                        resolved: String? = null, removed: Boolean = false) {
        val origin = session.origin
        val provider = if (chat) chatWidget else taskWidget
        for ((id, choice) in placed(context, origin, provider)) {
            val target = Target(id, origin, chat, choice)
            if (!session.current()) return
            if (!removed && only != null && target != only) continue
            val previous = saved(context, target, session)
            // Revocation also covers another widget pinned to the same default board.
            if (!chat && workspace != choice.workspace &&
                !(removed && (resolved == null || previous?.workspace == resolved))) continue
            val snapshot = answer ?: previous?.retry(removed, resolved)
            val encoded = snapshot?.encode(choice.workspace, session)
            if (!session.current()) return
            cache(context).edit().putString(key(id, origin), encoded).apply()
            val alarm = ListWidget.intent(context, provider, id, ListWidget.EXPIRE)
            val alarms = requireNotNull(context.getSystemService(AlarmManager::class.java))
            if (answer == null) alarms.cancel(alarm)
            else alarms.set(AlarmManager.RTC, answer.updated.plusSeconds(LIST_LIFE).toEpochMilli(), alarm)
            show(context, target, snapshot, session, arrivals = answer?.arrivals(previous).orEmpty())
        }
    }

    fun offline(context: Context, session: WidgetSession, only: Target? = null) {
        val origin = session.origin
        if (only?.chat != false) publish(context, session, true, null, only)
        if (only?.chat != true) for (choice in placed(context, origin, taskWidget).map { it.choice.workspace }.distinct()) {
            publish(context, session, false, null, only, choice)
        }
        if (only != null) return
        render(context, origin, usageWidget) { problem(tr("Usage"), tr("Usage unavailable"), "") }
        remaining(context, origin, emptyList()) { problem(tr("Usage remaining"), tr("Usage unavailable"), "") }
        render(context, origin, quickActions) { quickActions() }
    }

    fun update(context: Context, session: WidgetSession, feed: JSONObject?, chats: List<ChatRow>, only: Target?,
               feedRemoved: Boolean,
               stopped: () -> Boolean, get: (String) -> String) {
        val origin = session.origin
        if (only == null) render(context, origin, quickActions) { quickActions() }
        if (only?.chat != false) {
            publish(context, session, true, feed?.let { ListSnapshot(Instant.now(), chats, it.optInt("attention_count")) }, only, removed = feedRemoved)
            if (only != null) return
        }
        val tasks = if (only != null) listOf(only.choice.workspace) else placed(context, origin, taskWidget).map { it.choice.workspace }.distinct()
        val usage = if (only != null) emptyList() else placed(context, origin, usageWidget).map { it.choice.workspace }.distinct()
        val limits = if (only != null) emptyList() else placed(context, origin, remainingWidget).map { it.choice.workspace }.distinct()
        if (only == null && limits.isEmpty()) remaining(context, origin, emptyList())
        if (tasks.isEmpty() && usage.isEmpty() && limits.isEmpty()) return
        var metadataRemoved = false
        val workspaces = attempt(stopped, { metadataRemoved = true }) {
            JSONObject(get("/api/workspaces")).getJSONArray("workspaces").let { rows -> (0 until rows.length()).map(rows::getJSONObject) }
        }
        val projects = if (tasks.isEmpty() || workspaces.isNullOrEmpty()) null else
            attempt(stopped, { metadataRemoved = true }) { JSONArray(get("/api/projects")) }
        val readings = mutableListOf<Shown>()
        for (choice in (tasks + usage + limits).distinct()) {
            // A chosen workspace that is gone shows as unavailable, never as another one.
            val workspace = workspaces?.firstOrNull { choice == null || it.optString("name") == choice }
            val name = workspace?.optString("name").orEmpty()
            val color = workspace?.optString("color")
            if (choice in tasks) {
                var removed = metadataRemoved || (workspaces != null && workspace == null)
                val board = if (workspace == null || projects == null) null else
                    attempt(stopped, { removed = true }) { parseTasks(JSONObject(get(scopedPath("/api/tasks", name))), projects, name) }
                if (stopped()) return
                publish(context, session, false, board?.takeUnless { it.unreadable }?.let {
                    ListSnapshot(Instant.now(), board = it, workspace = name, color = color)
                }, only, choice, if (metadataRemoved || workspaces == null) null else workspace?.optString("name") ?: choice, removed)
            }
            if (choice in usage) {
                val rows = if (workspace == null) null else
                    attempt(stopped) { parseUsage(JSONObject(get(scopedPath("/api/stats?range=today", name))), name) }
                render(context, origin, usageWidget, { it.workspace == choice }) {
                    if (rows == null) problem(tr("Usage"), tr("Usage unavailable"), "") else usage(rows, color, name, chosen = choice != null)
                }
            }
            if (choice in limits) readings += if (workspace == null) Shown(choice, null, "", Remaining.Unavailable) else attempt(stopped) {
                try {
                    val data = JSONObject(get(scopedPath("/api/openusage/limits", name)))
                    Shown(choice, color, name, parseRemaining(data), data)
                } catch (e: Refused) {
                    Shown(choice, color, name, remainingProblem(e.code))
                }
            } ?: Shown(choice, color, name, Remaining.Unavailable)
        }
        if (limits.isNotEmpty()) remaining(context, origin, readings)
    }

    /** One workspace's answer, with its [data] when that has readings to draw again later. */
    private class Shown(val choice: String?, val color: String?, val workspace: String, val state: Remaining, val data: JSONObject? = null)

    /**
     * Replaces the saved readings of [origin] with [shown] and draws them, or [empty] when there are none.
     * Saving and drawing are one step, so an alarm cannot bring back what a sign-out has just removed.
     */
    @Synchronized
    private fun remaining(context: Context, origin: String, shown: List<Shown>, empty: (WidgetViews.(WidgetChoice) -> RemoteViews)? = null) {
        val now = Instant.now()
        val saved = JSONArray()
        for (item in shown) if (item.state is Remaining.Accounts) {
            saved.put(JSONObject().put("choice", item.choice).put("color", item.color).put("workspace", item.workspace).put("data", item.data))
        }
        cache(context).edit().apply {
            if (saved.length() == 0) remove("limits:$origin")
            else putString("limits:$origin", JSONObject().put("received", now.toEpochMilli()).put("shown", saved).toString())
        }.apply()
        if (empty != null) render(context, origin, remainingWidget, draw = empty)
        for (item in shown) render(context, origin, remainingWidget, { it.workspace == item.choice }) {
            remaining(item.state, item.color, item.workspace, now)
        }
        schedule(context, now)
    }

    /** Draws the saved readings again once time alone has made the last drawing wrong. */
    @Synchronized
    fun redrawRemaining(context: Context) {
        val now = Instant.now()
        for ((origin, received, shown) in savedReadings(context)) for (item in shown) {
            render(context, origin, remainingWidget, { it.workspace == item.choice }) {
                remaining(aged(item.state as Remaining.Accounts, received, now), item.color, item.workspace, now)
            }
        }
        schedule(context, now)
    }

    private fun savedReadings(context: Context) = cache(context).all.filterKeys { it.startsWith("limits:") }.mapNotNull { (key, raw) ->
        runCatching {
            val saved = JSONObject(raw as String)
            val shown = saved.getJSONArray("shown").let { rows -> (0 until rows.length()).map(rows::getJSONObject) }.map {
                Shown(it.opt("choice") as? String, it.opt("color") as? String, it.getString("workspace"), parseRemaining(it.getJSONObject("data")))
            }
            Triple(key.removePrefix("limits:"), Instant.ofEpochMilli(saved.getLong("received")), shown)
        }.getOrNull()
    }

    /**
     * The alarm does not wake the phone: a sleeping one shows nobody an old reading, and it runs on the next wake-up.
     * Ten minutes is the shortest window Android allows without the exact alarm permission.
     */
    private fun schedule(context: Context, now: Instant) {
        val alarms = requireNotNull(context.getSystemService(AlarmManager::class.java))
        val next = savedReadings(context).flatMap { (_, received, shown) ->
            shown.map { nextChange(it.state as Remaining.Accounts, received, now) }
        }.minOrNull()
        val intent = RemainingWidget.changed(context)
        if (next == null) alarms.cancel(intent) else alarms.setWindow(AlarmManager.RTC, next.toEpochMilli(), 600_000, intent)
    }

    /** A stopped worker has a replacement coming, so it must not draw its cancelled read as a failure. */
    private fun <T> attempt(stopped: () -> Boolean, onRemoved: () -> Unit = {}, read: () -> T): T? = try {
        read()
    } catch (e: SignedOut) {
        throw e
    } catch (e: Exception) {
        if (stopped()) throw e
        if (e is Refused && e.removed) onRemoved()
        null
    }

    private fun cache(context: Context) = context.getSharedPreferences("widget-chats", Context.MODE_PRIVATE)

    @Synchronized
    fun forget(context: Context, origin: String) {
        val saved = cache(context)
        saved.edit().apply {
            saved.all.keys.filter { it.substringAfter(':') == origin }.forEach { remove(it) }
        }.apply()
    }

    private fun render(context: Context, origin: String?, provider: Class<out CiaobotWidget>,
                       only: (WidgetChoice) -> Boolean = { true }, idOnly: Int? = null, checking: Boolean = false,
                       arrivals: Set<String> = emptySet(), privateSession: WidgetSession? = null,
                       draw: WidgetViews.(WidgetChoice) -> RemoteViews) {
        val manager = AppWidgetManager.getInstance(context)
        for (widget in placed(context, origin, provider).filter { (idOnly == null || it.id == idOnly) && only(it.choice) }) {
            val id = widget.id
            // A forgotten server is replaced in the widget's settings.
            val forgotten = origin == null && widget.choice.server != null
            fun view(size: SizeF) = WidgetViews(context, size, origin?.let(::serverLabel).orEmpty(),
                { if (forgotten) WidgetSettingsActivity.intent(context, id) else updateIntent(context, origin, it) },
                { quickIntent(context, origin, it) },
                if (provider == chatWidget || provider == taskWidget) ListWidget.intent(context, provider, id, ListWidget.REFRESH) else null,
                checking, arrivals = arrivals).draw(widget.choice)
            val options = manager.getAppWidgetOptions(id)
            val exact = if (Build.VERSION.SDK_INT < 31) null else @Suppress("DEPRECATION")
                options.getParcelableArrayList<SizeF>(AppWidgetManager.OPTION_APPWIDGET_SIZES)?.distinct()?.take(16)
            val views = if (Build.VERSION.SDK_INT >= 31 && !exact.isNullOrEmpty()) RemoteViews(exact.associateWith(::view))
            else {
                // Older launchers report portrait as the narrow, tall pair.
                val info = manager.getAppWidgetInfo(id)
                RemoteViews(
                    view(size(options, info, AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, context)),
                    view(size(options, info, AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, context))
                )
            }
            // Building all launcher sizes can take time. Check again at the IPC boundary,
            // including for alarm redraws that run without an UpdateWorker.
            if (privateSession != null && !privateSession.current()) {
                cache(context).edit().remove(key(id, privateSession.origin)).apply()
                render(context, origin, provider, only, id) { unavailable(provider == chatWidget) }
            } else manager.updateAppWidget(id, views)
        }
    }

    private fun size(options: Bundle, info: AppWidgetProviderInfo?, width: String, height: String, context: Context): SizeF {
        val density = context.resources.displayMetrics.density
        return SizeF(
            options.getInt(width).takeIf { it > 0 }?.toFloat() ?: ((info?.minWidth ?: 0) / density),
            options.getInt(height).takeIf { it > 0 }?.toFloat() ?: ((info?.minHeight ?: 0) / density)
        )
    }
}
