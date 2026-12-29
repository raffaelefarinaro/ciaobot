package com.raffaelefarinaro.ciaobot

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.text.format.DateFormat
import android.view.View
import android.widget.RemoteViews
import org.json.JSONObject
import java.util.Date

abstract class CiaobotWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        Updates.start(context)
        Updates.refresh(context)
    }
}

class ChatsWidget : CiaobotWidget()
class TasksWidget : CiaobotWidget()
class UsageWidget : CiaobotWidget()

internal object Widgets {
    private enum class Kind(val provider: Class<out CiaobotWidget>, val title: String) {
        CHATS(ChatsWidget::class.java, "Chats"),
        TASKS(TasksWidget::class.java, "Tasks"),
        USAGE(UsageWidget::class.java, "Usage")
    }

    private fun ids(context: Context, kind: Kind) = AppWidgetManager.getInstance(context)
        .getAppWidgetIds(ComponentName(context, kind.provider))

    fun message(context: Context, origin: String?, text: String) {
        for (kind in Kind.entries) render(context, origin, kind, text)
    }

    fun update(context: Context, origin: String, chats: List<ChatRow>, get: (String) -> JSONObject) {
        val clock = DateFormat.getTimeFormat(context).format(Date())
        val chatLines = chats.take(3).map {
            val label = when {
                it.needsInput -> "Needs you"
                it.unread -> "Unread"
                it.working -> "Working"
                else -> it.workspace
            }
            WidgetLine(if (label.isBlank()) it.title else "$label · ${it.title}", "/chat/${it.id}")
        }
        render(context, origin, Kind.CHATS, "No open chats", chatLines, clock)
        val boards = listOf(Kind.TASKS, Kind.USAGE).filter { ids(context, it).isNotEmpty() }
        if (boards.isEmpty()) return
        val workspace = try {
            get("/api/workspaces").getJSONArray("workspaces").getJSONObject(0).getString("name")
        } catch (e: SignedOut) {
            throw e
        } catch (_: Exception) {
            boards.forEach { render(context, origin, it, "Workspace unavailable") }
            return
        }
        for (kind in boards) {
            try {
                val scope = "${displayText(workspace)} · $clock"
                if (kind == Kind.TASKS) {
                    val lines = taskLines(get(scopedPath("/api/tasks", workspace)), workspace)
                    render(context, origin, kind, "No open tasks", lines, scope, scopedPath("/widget/tasks", workspace))
                } else {
                    val lines = usageLines(get(scopedPath("/api/stats?range=today", workspace)), workspace)
                    render(context, origin, kind, "Usage unavailable", lines, scope, "/stats")
                }
            } catch (e: SignedOut) {
                throw e
            } catch (_: Exception) {
                render(context, origin, kind, "Couldn’t refresh · Open Ciaobot")
            }
        }
    }

    private fun render(
        context: Context, origin: String?, kind: Kind, empty: String,
        lines: List<WidgetLine> = emptyList(), scope: String = "", path: String = "/"
    ) {
        val targets = ids(context, kind)
        if (targets.isEmpty() || origin != Servers.active(context)) return
        val views = RemoteViews(context.packageName, R.layout.widget_card)
        views.setTextViewText(R.id.widget_title, kind.title)
        views.setTextViewText(R.id.widget_scope, scope)
        views.setOnClickPendingIntent(R.id.widget_root, updateIntent(context, origin, path))
        val rows = lines.ifEmpty { listOf(WidgetLine(empty, path)) }
        listOf(R.id.widget_first, R.id.widget_second, R.id.widget_third).forEachIndexed { i, id ->
            val row = rows.getOrNull(i)
            views.setViewVisibility(id, if (row == null) View.GONE else View.VISIBLE)
            views.setTextViewText(id, row?.text.orEmpty())
            views.setOnClickPendingIntent(id, row?.let { updateIntent(context, origin, it.path) })
        }
        AppWidgetManager.getInstance(context).updateAppWidget(targets, views)
    }
}
