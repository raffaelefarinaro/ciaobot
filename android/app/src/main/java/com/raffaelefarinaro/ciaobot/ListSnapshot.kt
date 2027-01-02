package com.raffaelefarinaro.ciaobot

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.time.Instant
import java.util.Base64

/** Captured from the request, never inferred from the cookie present when a response arrives. */
internal class WidgetSession private constructor(val origin: String, val fingerprint: String) {
    fun matches(cookie: String?) = from(origin, cookie)?.fingerprint == fingerprint
    fun current() = matches(Servers.cookie(origin))

    companion object {
        fun from(origin: String, cookie: String?): WidgetSession? {
            if (cookie.isNullOrBlank()) return null
            val bytes = MessageDigest.getInstance("SHA-256").digest("$origin\u0000$cookie".toByteArray())
            return WidgetSession(origin, Base64.getEncoder().encodeToString(bytes))
        }
    }
}

/** Persist only what the launcher needs, never task descriptions, transcripts or project metadata. */
internal data class ListSnapshot(
    val updated: Instant,
    val chats: List<ChatRow> = emptyList(), val attention: Int = 0,
    val board: TaskBoard? = null, val workspace: String? = null, val color: String? = null,
    val failed: Boolean = false
) {
    /** A default workspace can change even though the widget choice stays null. */
    fun retry(removed: Boolean, resolved: String? = null): ListSnapshot? =
        if (removed || resolved != null && workspace != resolved) null else copy(failed = true)

    /** Only animate a known item changing state. A redraw or the first load has no transition. */
    fun arrivals(previous: ListSnapshot?): Set<String> {
        if (previous == null || failed || previous.failed || !fresh(previous.updated, updated)) return emptySet()
        if (board == null) {
            val before = previous.chats.associateBy { it.id }
            return chats.filter { row -> row.tier == Tier.UNREAD && before[row.id]?.let {
                it.tier != Tier.UNREAD || it.activity != row.activity
            } == true }.mapTo(mutableSetOf()) { it.id }
        }
        if (workspace != previous.workspace) return emptySet()
        val before = previous.board?.cards.orEmpty().associateBy { it.id }
        return board.cards.filter { row -> (row.review || row.inReview) && before[row.id]?.let {
            !it.review && !it.inReview
        } == true }.mapTo(mutableSetOf()) { it.id }
    }

    fun encode(choice: String?, session: WidgetSession): String {
        val json = JSONObject().put("session", session.fingerprint)
            .put("time", updated.toEpochMilli()).put("failed", failed).put("choice", choice)
        if (board == null) {
            json.put("attention", attention).put("chats", JSONArray(chats.map {
                JSONObject().put("chat_id", it.id).put("title", it.title).put("workspace", it.workspace)
                    .put("last_activity_at", it.activity).put("needs_input", it.needsInput).put("unread", it.unread)
                    .put("working", it.working).put("project", it.project).put("color", it.color)
            }))
        } else {
            json.put("workspace", workspace).put("color", color).put("reviews", board.reviews).put("working", board.working)
                .put("cards", JSONArray(board.cards.map {
                    JSONObject().put("id", it.id).put("title", it.title).put("project", it.project)
                        .put("status", it.status).put("review", it.review).put("mark", it.mark?.name)
                }))
        }
        return json.toString()
    }

    companion object {
        fun decode(raw: String?, chat: Boolean, choice: String?, session: WidgetSession?): ListSnapshot? = runCatching {
            if (session == null) return null
            val json = JSONObject(raw ?: return null)
            if (json.opt("session") != session.fingerprint) return null
            if ((json.opt("choice") as? String) != choice || json.has("chats") != chat) return null
            val updated = Instant.ofEpochMilli(json.getLong("time"))
            val failed = json.getBoolean("failed")
            if (chat) {
                val rows = json.getJSONArray("chats")
                val byID = (0 until rows.length()).map(rows::getJSONObject).associateBy { it.getString("chat_id") }
                val chats = parseChats(json).map {
                    val row = byID.getValue(it.id)
                    it.copy(project = row.getString("project"), color = row.opt("color") as? String)
                }
                ListSnapshot(updated, chats, json.getInt("attention"), failed = failed)
            } else {
                val workspace = json.getString("workspace")
                if (choice != null && choice != workspace) return null
                scopedPath("/widget/tasks", workspace)
                val rows = json.getJSONArray("cards")
                val cards = (0 until rows.length()).map(rows::getJSONObject).map {
                    val status = it.getString("status")
                    TaskCard(it.getString("id"), it.getString("title"), taskLanes().getValue(status), it.getString("project"),
                        (it.opt("mark") as? String)?.let(Tier::valueOf), it.getBoolean("review"), status)
                }
                ListSnapshot(updated, board = TaskBoard(cards, json.getInt("working"), false, json.getInt("reviews")),
                    workspace = workspace, color = json.opt("color") as? String, failed = failed)
            }
        }.getOrNull()
    }
}
