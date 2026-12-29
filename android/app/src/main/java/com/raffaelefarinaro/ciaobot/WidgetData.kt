package com.raffaelefarinaro.ciaobot

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject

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
    if (route != "/widget/tasks" && !(route.startsWith("/widget/tasks/") &&
            taskID.matches(route.removePrefix("/widget/tasks/")))) return false
    return runCatching {
        val workspace = (BASE + path).toHttpUrl().queryParameter("workspace") ?: return false
        scopedPath(route, workspace) == path
    }.getOrDefault(false)
}

internal data class ChatRow(
    val id: String, val title: String, val workspace: String, val activity: String,
    val needsInput: Boolean, val unread: Boolean, val working: Boolean
) {
    val attention get() = needsInput || unread
    val key get() = "$id/$activity/$needsInput"
    val tier get() = when {
        needsInput -> 0
        unread -> 1
        working -> 2
        else -> 3
    }
}

private fun JSONArray.rows() = (0 until length()).mapNotNull { optJSONObject(it) }
private fun JSONObject.text(name: String) = opt(name) as? String ?: ""

internal fun parseChats(feed: JSONObject): List<ChatRow> = feed.getJSONArray("chats").rows().mapNotNull {
    val id = it.text("chat_id").takeIf(chatID::matches) ?: return@mapNotNull null
    ChatRow(id, displayText(it.text("title")).ifEmpty { "Untitled chat" }, displayText(it.text("workspace")),
        it.text("last_activity_at").take(64), it.opt("needs_input") == true,
        it.opt("unread") == true, it.opt("working") == true)
}.distinctBy { it.id }.sortedBy { it.tier }

internal data class WidgetLine(val text: String, val path: String)

internal fun taskLines(board: JSONObject, workspace: String): List<WidgetLine> {
    require(board.getString("workspace") == workspace)
    val tasks = board.getJSONArray("tasks").rows().filter {
        taskID.matches(it.text("id")) && it.opt("title") is String
    }.associateBy { it.text("id") }
    val order = board.optJSONObject("order")?.optJSONObject("sequences")
    val lanes = linkedMapOf("in_review" to "Review", "backlog" to "To do", "in_progress" to "In progress")
    return buildList {
        for ((lane, label) in lanes) {
            val sequence = order?.optJSONArray(lane) ?: JSONArray()
            val ids = (0 until sequence.length()).map { sequence.optString(it) }
            for (id in (ids + tasks.keys).distinct()) {
                val task = tasks[id]?.takeIf { it.text("status") == lane } ?: continue
                val status = when (task.text("attempt_state")) {
                    "needs_you" -> "Needs you"
                    "running" -> "Working"
                    "ready_for_review" -> "Review"
                    else -> label
                }
                val title = displayText(task.text("title")).ifEmpty { "Untitled task" }
                add(WidgetLine("$status · $title", scopedPath("/widget/tasks/$id", workspace)))
                if (size == 3) return@buildList
            }
        }
    }
}

internal fun usageLines(stats: JSONObject, workspace: String): List<WidgetLine> {
    require(stats.getString("workspace") == workspace)
    val today = stats.getJSONObject("today")
    fun count(field: String) = today.getLong(field).also { require(it >= 0) }
    return listOf(
        WidgetLine("Messages sent   ${count("messages_sent")}", "/stats"),
        WidgetLine("Chats opened   ${count("chats_opened")}", "/stats"),
        WidgetLine("Tasks completed   ${count("tasks_completed")}", "/stats")
    )
}
