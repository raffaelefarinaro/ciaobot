package com.raffaelefarinaro.ciaobot

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneOffset

private val chatID = Regex("[A-Za-z0-9_-]{1,200}")
private val taskID = Regex("[a-f0-9]{32}")
private const val BASE = "https://localhost"
private val unsafeText = Regex("[\\p{Cc}\\p{Zl}\\p{Zp}\\u202A-\\u202E\\u2066-\\u2069]+")

internal fun displayText(raw: String): String = unsafeText.replace(raw, " ").trim().take(160)

internal fun scopedPath(path: String, workspace: String): String {
    require(workspace.length in 1..200 && workspace.isNotBlank() && !unsafeText.containsMatchIn(workspace))
    return (BASE + path).toHttpUrl().newBuilder().addQueryParameter("workspace", workspace)
        .build().toString().removePrefix(BASE)
}

internal fun validWidgetPath(path: String): Boolean {
    if (path == "/" || path == "/stats") return true
    if (path.startsWith("/chat/")) return chatID.matches(path.removePrefix("/chat/"))
    val route = path.substringBefore('?')
    if (route != "/widget/tasks" && route != "/widget/tasks/new" && !(route.startsWith("/widget/tasks/") &&
            taskID.matches(route.removePrefix("/widget/tasks/")))) return false
    return runCatching {
        val workspace = (BASE + path).toHttpUrl().queryParameter("workspace") ?: return false
        scopedPath(route, workspace) == path
    }.getOrDefault(false)
}

/** Home's tiers in its order and words (`ChatGlanceStatus` on iOS and Mac). */
internal enum class Tier {
    NEEDS_YOU, UNREAD, WORKING, EARLIER;

    val heading get() = when (this) {
        NEEDS_YOU -> tr("needs you")
        UNREAD -> tr("unread")
        WORKING -> tr("working")
        EARLIER -> tr("earlier")
    }
    val phrase get() = when (this) {
        NEEDS_YOU -> tr("waiting for you")
        UNREAD -> tr("new reply")
        WORKING -> tr("agent is working")
        EARLIER -> tr("no new activity")
    }
    val glyphName get() = when (this) {
        NEEDS_YOU -> tr("Needs your answer")
        UNREAD -> tr("Unread chat")
        WORKING -> tr("Working")
        EARLIER -> null
    }
}

internal data class ChatRow(
    val id: String, val title: String, val workspace: String, val activity: String,
    val needsInput: Boolean, val unread: Boolean, val working: Boolean,
    val project: String = "", val color: String? = null
) {
    val attention get() = needsInput || unread
    val key get() = "$id/$activity/$needsInput"
    val tier get() = when {
        needsInput -> Tier.NEEDS_YOU
        unread -> Tier.UNREAD
        working -> Tier.WORKING
        else -> Tier.EARLIER
    }
}

private fun JSONArray.rows() = (0 until length()).mapNotNull { optJSONObject(it) }
private fun JSONObject.text(name: String) = opt(name) as? String ?: ""

/** Reads the feed. `widget=1` adds each workspace's colour and its chats' project names. */
internal fun parseChats(feed: JSONObject): List<ChatRow> {
    val groups = feed.optJSONArray("widget_workspaces")?.rows().orEmpty()
    val colors = groups.associate { it.text("name") to it.text("color") }
    val projects = groups.flatMap { it.optJSONArray("chats")?.rows().orEmpty() }
        .associate { it.text("chat_id") to displayText(it.text("project_name")) }
    return feed.getJSONArray("chats").rows().mapNotNull {
        val id = it.text("chat_id").takeIf(chatID::matches) ?: return@mapNotNull null
        ChatRow(id, displayText(it.text("title")).ifEmpty { tr("Untitled chat") }, displayText(it.text("workspace")),
            it.text("last_activity_at").take(64), it.opt("needs_input") == true,
            it.opt("unread") == true, it.opt("working") == true,
            projects[id].orEmpty(), colors[it.text("workspace")])
    }.distinctBy { it.id }.sortedBy { it.tier }
}

internal fun attentionText(count: Int) = when {
    count <= 0 -> tr("nothing needs your attention")
    count == 1 -> tr("1 chat needs your attention")
    else -> tr("{n} chats need your attention", "n" to count)
}

/** The engine writes Python ISO timestamps, with an offset or without one (UTC). */
internal fun parseTime(raw: String): Instant? = runCatching { OffsetDateTime.parse(raw).toInstant() }.getOrNull()
    ?: runCatching { LocalDateTime.parse(raw).toInstant(ZoneOffset.UTC) }.getOrNull()

/** "now", "5m", "3h", "2d"; null past a week, where the caller prints a short date. */
internal fun shortAge(then: Instant, now: Instant): String? {
    val seconds = maxOf(0, now.epochSecond - then.epochSecond)
    return when {
        seconds < 60 -> tr("now")
        seconds < 3600 -> tr("{n}m", "n" to seconds / 60)
        seconds < 86_400 -> tr("{n}h", "n" to seconds / 3600)
        seconds < 7 * 86_400 -> tr("{n}d", "n" to seconds / 86_400)
        else -> null
    }
}

/** How many leading rows fit in [available] when each new group adds a heading and a gap. */
internal fun <T> fitting(rows: List<T>, available: Float, row: Float, heading: Float, gap: Float, group: (T) -> Any): Int {
    var used = 0f
    for ((index, item) in rows.withIndex()) {
        val starts = index == 0 || group(rows[index - 1]) != group(item)
        used += row + if (!starts) 0f else heading + if (index == 0) 0f else gap
        if (used > available) return index
    }
    return rows.size
}

internal data class TaskCard(
    val id: String, val title: String, val lane: String, val project: String, val mark: Tier?, val review: Boolean
)

internal data class TaskBoard(val cards: List<TaskCard>, val working: Int, val unreadable: Boolean)

/** The first four cards in the board's own order within each lane (`TaskGlance` on iOS and Mac). */
internal fun parseTasks(board: JSONObject, projects: JSONArray, workspace: String): TaskBoard {
    require(board.getString("workspace") == workspace)
    val all = board.getJSONArray("tasks")
    val tasks = all.rows().filter {
        taskID.matches(it.text("id")) && it.opt("title") is String && it.opt("status") is String
    }
    val byID = tasks.associateBy { it.text("id") }
    val names = projects.rows().filter { it.text("workspace") == workspace }
        .associate { it.text("project_id") to displayText(it.text("name")) }
    val order = board.optJSONObject("order")?.optJSONObject("sequences")
    val lanes = linkedMapOf("in_review" to tr("In review"), "backlog" to tr("To do"), "in_progress" to tr("In progress"))
    val cards = lanes.flatMap { (lane, label) ->
        val sequence = order?.optJSONArray(lane) ?: JSONArray()
        val ids = (0 until sequence.length()).map { sequence.optString(it) }
        (ids + byID.keys).distinct().mapNotNull { byID[it] }.filter { it.text("status") == lane }.map {
            // A turn that ended without a report asked for nothing.
            val attempt = if (it.opt("attempt_unreported") == true) "" else it.text("attempt_state")
            TaskCard(it.text("id"), displayText(it.text("title")).ifEmpty { tr("Untitled task") }, label,
                names[it.text("project_id")].orEmpty().ifEmpty { displayText(workspace) },
                when (attempt) { "needs_you" -> Tier.NEEDS_YOU; "running" -> Tier.WORKING; else -> null },
                attempt == "ready_for_review")
        }
    }
    return TaskBoard(cards.take(4), tasks.count { it.text("status") == "in_progress" }, tasks.size != all.length())
}

internal data class UsageRow(val label: String, val today: Long, val average: Double?)

internal fun parseUsage(stats: JSONObject, workspace: String): List<UsageRow> {
    require(stats.getString("workspace") == workspace)
    val today = stats.getJSONObject("today")
    return listOf(
        tr("Messages sent") to "messages_sent", tr("Chats opened") to "chats_opened", tr("Tasks completed") to "tasks_completed",
        tr("Chats archived") to "chats_archived", tr("Projects worked on") to "projects_worked_on"
    ).map { (label, field) ->
        UsageRow(label, today.getLong(field).also { require(it >= 0) },
            (today.opt("avg_${field}_30d") as? Number)?.toDouble()?.takeIf { it.isFinite() })
    }
}
