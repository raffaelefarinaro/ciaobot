package com.raffaelefarinaro.ciaobot

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class WidgetDataTest {
    @Test fun originsAndRoutesStayOnTheSavedServer() {
        assertTrue(validOrigin("https://example.org"))
        assertTrue(validOrigin("https://192.168.1.2:8123"))
        assertFalse(validOrigin("http://192.168.1.2:8123"))
        assertEquals(BuildConfig.DEBUG, validOrigin("http://10.0.2.2:8123"))
        for (origin in listOf("https://u@example.org", "http://example.org", "https://example.org/?x", "file:///")) {
            assertFalse(validOrigin(origin))
        }
        assertTrue(validWidgetPath("/chat/a_Z-12"))
        val route = scopedPath("/widget/tasks/${"a".repeat(32)}", "A+B & café")
        assertTrue(validWidgetPath(route))
        assertTrue(route.contains("A%2BB%20%26%20caf%C3%A9"))
        for (path in listOf("//evil", "/chat/..", "/chat/a%2Fb", "/chat/a?x", "/chat/${"a".repeat(201)}",
            "/widget/tasks", "/widget/tasks/no?workspace=w", "$route&workspace=x", "$route#other")) {
            assertFalse(path, validWidgetPath(path))
        }
    }

    @Test fun invalidChatsDoNotCrowdOutAttentionAndActivityDeduplicates() {
        val feed = JSONObject("""{"chats":[
            {"chat_id":"../a"},{"chat_id":"/b"},{"chat_id":"#c"},{"chat_id":"d?"},
            {"chat_id":"old"},{"chat_id":"busy","working":true},
            {"chat_id":"read","unread":"true"},
            {"chat_id":"reply","unread":true,"last_activity_at":"t"},
            {"chat_id":"ask","title":"\u202eAsk\nme","needs_input":true}
        ]}""")
        val rows = parseChats(feed)
        assertEquals(listOf("ask", "reply", "busy"), rows.take(3).map { it.id })
        assertEquals("Ask me", rows.first().title)
        assertEquals(2, rows.count { it.attention })
        val reply = rows[1]
        assertEquals(reply.key, reply.copy(title = "renamed").key)
        assertNotEquals(reply.key, reply.copy(activity = "later").key)
        assertNotEquals(reply.key, reply.copy(needsInput = true).key)
    }

    @Test fun boardUsesLaneAndSequenceOrderAndChecksScope() {
        val a = "a".repeat(32)
        val b = "b".repeat(32)
        val c = "c".repeat(32)
        val board = JSONObject("""{"workspace":"Work","order":{"sequences":{"backlog":["$b","$b","$c"]}},
            "tasks":[{"id":"wrong","title":"Bad","status":"in_review"},
            {"id":"$a","title":"Last","status":"backlog"},
            {"id":"$b","title":"Second","status":"backlog","attempt_state":"running"},
            {"id":"$c","title":"First","status":"in_review"}]}""")
        val lines = taskLines(board, "Work")
        assertEquals(listOf("Review · First", "Working · Second", "To do · Last"), lines.map { it.text })
        assertTrue(lines.all { validWidgetPath(it.path) })
        assertThrows(IllegalArgumentException::class.java) { taskLines(board, "Other") }
    }

    @Test fun usageRequiresMatchingWorkspaceAndNonnegativeCounts() {
        val stats = JSONObject("""{"workspace":"Work","today":{"messages_sent":42,"chats_opened":3,"tasks_completed":0}}""")
        assertEquals("Messages sent   42", usageLines(stats, "Work").first().text)
        assertThrows(IllegalArgumentException::class.java) { usageLines(stats, "Other") }
        stats.getJSONObject("today").put("tasks_completed", -1)
        assertThrows(IllegalArgumentException::class.java) { usageLines(stats, "Work") }
    }
}
