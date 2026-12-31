package com.raffaelefarinaro.ciaobot

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.appwidget.AppWidgetProviderInfo
import android.content.ComponentName
import android.content.Context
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
}

class ChatsWidget : CiaobotWidget()
class TasksWidget : CiaobotWidget()
class UsageWidget : CiaobotWidget()
class QuickActionsWidget : CiaobotWidget()

internal object Widgets {
    private val quickActions = QuickActionsWidget::class.java
    private val boards get() = mapOf(TasksWidget::class.java to tr("Tasks"), UsageWidget::class.java to tr("Usage"))

    private fun ids(context: Context, provider: Class<out CiaobotWidget>) = AppWidgetManager.getInstance(context)
        .getAppWidgetIds(ComponentName(context, provider))

    fun noServer(context: Context) {
        forget(context)
        problem(context, null, ChatsWidget::class.java, tr("Chats"), tr("Add a server"), tr("Open Ciaobot to connect."))
        for ((provider, title) in boards) problem(context, null, provider, title, tr("Add a server"), tr("Open Ciaobot to connect."))
        render(context, null, quickActions) { quickActions() }
    }

    fun signedOut(context: Context, origin: String) {
        forget(context)
        val detail = tr("Sign in to {server} in Ciaobot.", "server" to serverLabel(origin))
        problem(context, origin, ChatsWidget::class.java, tr("Chats"), tr("Signed out"), detail)
        problem(context, origin, TasksWidget::class.java, tr("Tasks"), tr("Sign in to see tasks"), detail)
        problem(context, origin, UsageWidget::class.java, tr("Usage"), tr("Sign in to see usage"), detail)
        render(context, origin, quickActions) { quickActions() }
    }

    /** Cached chats keep their place, but cannot claim that an agent is still working. */
    fun offline(context: Context, origin: String) {
        val saved = cache(context)
        val feed = saved.getString("feed", null)?.takeIf { saved.getString("origin", null) == origin }
            ?.let { runCatching { JSONObject(it) }.getOrNull() }
        if (feed == null) {
            problem(context, origin, ChatsWidget::class.java, tr("Chats"), tr("Can't reach {server}", "server" to serverLabel(origin)),
                tr("Chats show here when it's back."))
        } else {
            val rows = parseChats(feed).map { it.copy(working = false) }.sortedBy { it.tier }
            chats(context, origin, rows, feed, Instant.ofEpochMilli(saved.getLong("time", 0)), live = false)
        }
        problem(context, origin, TasksWidget::class.java, tr("Tasks"), tr("Task board unavailable"), "")
        problem(context, origin, UsageWidget::class.java, tr("Usage"), tr("Usage unavailable"), "")
        render(context, origin, quickActions) { quickActions() }
    }

    fun update(context: Context, origin: String, feed: JSONObject, chats: List<ChatRow>,
               stopped: () -> Boolean, get: (String) -> String) {
        render(context, origin, quickActions) { quickActions() }
        val now = Instant.now()
        if (ids(context, ChatsWidget::class.java).isEmpty()) forget(context)
        else {
            cache(context).edit().putString("origin", origin).putString("feed", feed.toString())
                .putLong("time", now.toEpochMilli()).apply()
            chats(context, origin, chats, feed, now, live = true)
        }
        val tasks = ids(context, TasksWidget::class.java).isNotEmpty()
        val usage = ids(context, UsageWidget::class.java).isNotEmpty()
        if (!tasks && !usage) return
        val choice = attempt(stopped) { JSONObject(get("/api/workspaces")).getJSONArray("workspaces").getJSONObject(0) }
        val name = choice?.optString("name").orEmpty()
        val color = choice?.optString("color")
        if (tasks) {
            val board = attempt(stopped) {
                parseTasks(JSONObject(get(scopedPath("/api/tasks", name))), JSONArray(get("/api/projects")), name)
            }
            if (board == null) problem(context, origin, TasksWidget::class.java, tr("Tasks"), tr("Task board unavailable"), "")
            else render(context, origin, TasksWidget::class.java) { tasks(board, color, name) }
        }
        if (usage) {
            val rows = attempt(stopped) { parseUsage(JSONObject(get(scopedPath("/api/stats?range=today", name))), name) }
            if (rows == null) problem(context, origin, UsageWidget::class.java, tr("Usage"), tr("Usage unavailable"), "")
            else render(context, origin, UsageWidget::class.java) { usage(rows, color, name) }
        }
    }

    /** A stopped worker has a replacement coming, so it must not draw its cancelled read as a failure. */
    private fun <T> attempt(stopped: () -> Boolean, read: () -> T): T? = try {
        read()
    } catch (e: SignedOut) {
        throw e
    } catch (e: Exception) {
        if (stopped()) throw e
        null
    }

    private fun cache(context: Context) = context.getSharedPreferences("widget-chats", Context.MODE_PRIVATE)
    private fun forget(context: Context) = cache(context).edit().clear().apply()

    /** Drops the saved chats of a server that was removed or signed out, even while another is active. */
    fun forget(context: Context, origin: String) {
        if (cache(context).getString("origin", null) == origin) forget(context)
    }

    private fun chats(context: Context, origin: String, rows: List<ChatRow>, feed: JSONObject, updated: Instant, live: Boolean) =
        render(context, origin, ChatsWidget::class.java) {
            chats(rows, feed.optInt("attention_count"), updated, live, Instant.now())
        }

    private fun problem(
        context: Context, origin: String?, provider: Class<out CiaobotWidget>, title: String, headline: String, detail: String
    ) = render(context, origin, provider) { problem(title, headline, detail) }

    private fun render(context: Context, origin: String?, provider: Class<out CiaobotWidget>, draw: WidgetViews.() -> RemoteViews) {
        if (origin != Servers.active(context)) return
        val manager = AppWidgetManager.getInstance(context)
        for (id in ids(context, provider)) {
            fun view(size: SizeF) = WidgetViews(context, size, origin?.let(::serverLabel).orEmpty(),
                { updateIntent(context, origin, it) }, { quickIntent(context, origin, it) }).draw()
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
            manager.updateAppWidget(id, views)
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
