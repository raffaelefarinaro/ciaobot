package com.raffaelefarinaro.ciaobot

import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class WidgetDataTest {
    private val origin = "https://example.org"
    private val cookie = "ciao_session=first-test-session"
    private val session = requireNotNull(WidgetSession.from(origin, cookie))

    @Test fun cachedListsCannotCrossLoginsOrAdoptLegacyRows() {
        val other = WidgetSession.from(origin, "ciao_session=another-test-session")
        val elsewhere = WidgetSession.from("https://other.example.org", cookie)
        val chatList = ListSnapshot(Instant.EPOCH, listOf(ChatRow("a", "Private", "Work", "", false, false, true)))
        val taskList = ListSnapshot(Instant.EPOCH, board = TaskBoard(listOf(
            TaskCard("a".repeat(32), "Private", "To do", "Demo", null, false)), 0, false), workspace = "Work")
        for (list in listOf(chatList, taskList)) for (failed in listOf(true, false)) {
            val snapshot = list.copy(failed = failed)
            val chat = snapshot.board == null
            val raw = snapshot.encode(null, session)
            assertFalse(raw.contains(cookie.substringAfter('=')))
            assertEquals(snapshot, ListSnapshot.decode(raw, chat, null, WidgetSession.from(origin, cookie)))
            for (wrong in listOf(other, elsewhere, null)) assertNull(ListSnapshot.decode(raw, chat, null, wrong))
            val legacy = JSONObject(raw).apply { remove("session") }.toString()
            assertNull(ListSnapshot.decode(legacy, chat, null, session))
        }
        assertNull(WidgetSession.from(origin, ""))
        assertNull(WidgetSession.from(origin, null))
    }

    @Test fun aReplacedCookieInvalidatesTheOriginalRequest() {
        assertTrue(session.matches(cookie))
        assertFalse(session.matches("ciao_session=replacement"))
        assertFalse(session.matches(null))
    }

    @Test fun accessFailuresAreDistinctFromTransientErrors() {
        val snapshot = ListSnapshot(Instant.EPOCH, board = TaskBoard(emptyList(), 0, false), workspace = "Work")
        for (code in listOf(403, 404)) assertNull(snapshot.retry(Refused(code).removed, "Work"))
        for (code in listOf(429, 503)) {
            assertEquals(snapshot.copy(failed = true), snapshot.retry(Refused(code).removed, "Work"))
            assertNull(snapshot.retry(Refused(code).removed, "Other"))
        }
    }

    @Test fun listCacheIsScopedAndKeepsTheOriginalTimeAcrossFailure() {
        val now = Instant.parse("2026-12-31T12:00:00Z")
        assertTrue(fresh(now, now.plusSeconds(899)))
        assertFalse(fresh(now, now.plusSeconds(900)))
        assertFalse(fresh(now, now.minusSeconds(1)))
        val board = parseTasks(JSONObject("""{"workspace":"Work","tasks":[{"id":"${"a".repeat(32)}",
            "title":"Prepare","status":"in_progress","attempt_state":"running","description":"private"}]}"""), JSONArray(), "Work")
        val tasks = ListSnapshot(now, board = board, workspace = "Work", failed = true)
        val raw = tasks.encode("Work", session)
        assertFalse(raw.contains("private"))
        assertEquals(tasks, ListSnapshot.decode(raw, false, "Work", session))
        assertNull(ListSnapshot.decode(raw, false, "Other", session))
        assertNull(ListSnapshot.decode(raw, false, null, session))
        assertNull(ListSnapshot.decode(raw, true, "Work", session))
        assertNull(ListSnapshot.decode("{}", true, null, session))
        val chats = ListSnapshot(now, listOf(ChatRow("a", "Title", "Work", "", false, false, true, "Demo", "blue")))
        assertEquals(chats, ListSnapshot.decode(chats.encode(null, session), true, null, session))
        val reply = chats.copy(chats = listOf(chats.chats.single().copy(working = false, unread = true)))
        assertEquals(setOf("a"), reply.arrivals(chats))
        assertTrue(reply.arrivals(reply).isEmpty())
        assertTrue(reply.arrivals(chats.copy(failed = true)).isEmpty())
        assertTrue(reply.arrivals(chats.copy(updated = now.minusSeconds(900))).isEmpty())
        val review = tasks.copy(failed = false, board = board.copy(cards = listOf(board.cards.single().copy(review = true, mark = null))))
        assertEquals(setOf("a".repeat(32)), review.arrivals(tasks.copy(failed = false)))
        assertTrue(review.arrivals(review).isEmpty())
    }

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
        assertTrue(validWidgetPath(scopedPath("/widget/tasks/new", "Work")))
        assertTrue(validWidgetPath(scopedPath("/widget/usage", "A+B & café")))
        assertTrue(validWidgetPath(scopedPath("/widget/usage/settings", "Work")))
        assertTrue(route.contains("A%2BB%20%26%20caf%C3%A9"))
        for (path in listOf("//evil", "/chat/..", "/chat/a%2Fb", "/chat/a?x", "/chat/${"a".repeat(201)}",
            "/widget/usage", "/widget/usage/settings", "/widget/usage/other?workspace=w", "/widget/usage?workspace=w&range=90",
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

    @Test fun widgetPageAddsProjectsAndWorkspaceColours() {
        val rows = parseChats(JSONObject("""{"chats":[{"chat_id":"a","workspace":"Work"},{"chat_id":"b","workspace":"Old"}],
            "widget_workspaces":[{"name":"Work","color":"amber","chats":[{"chat_id":"a","project_name":"Launch"}]}]}"""))
        assertEquals("Launch" to "amber", rows[0].project to rows[0].color)
        assertEquals("" to null, rows[1].project to rows[1].color)
    }

    @Test fun agesReadPythonTimestamps() {
        val now = Instant.parse("2026-12-31T12:00:00Z")
        fun age(raw: String) = shortAge(parseTime(raw)!!, now)
        assertEquals("now", age("2026-12-31T12:00:30+00:00"))
        assertEquals("5m", age("2026-12-31T11:55:00.123456"))
        assertEquals("3h", age("2026-12-31T10:00:00+01:00"))
        assertEquals("2d", age("2026-12-29T12:00:00Z"))
        assertNull(age("2026-12-01T12:00:00Z"))
        assertNull(parseTime(""))
    }

    @Test fun onlyWholeRowsAreCounted() {
        fun fits(space: Float) = fitting(listOf(1, 1, 2), space, 40f, 20f, 10f) { it }
        assertEquals(0, fits(59f))
        assertEquals(1, fits(60f))
        assertEquals(2, fits(169f))
        assertEquals(3, fits(170f))
    }

    @Test fun serverLabelKeepsPrivateHostsShort() {
        assertEquals("studio", serverLabel("https://studio.tailnet.ts.net"))
        assertEquals("studio:8443", serverLabel("https://studio.local:8443"))
        assertEquals("example.org", serverLabel("https://example.org"))
    }

    @Test fun boardUsesLaneAndSequenceOrderAndChecksScope() {
        val (a, b, c) = listOf("a", "b", "c").map { it.repeat(32) }
        val board = JSONObject("""{"workspace":"Work","order":{"sequences":{"backlog":["$b","$b","$c"]}},
            "tasks":[{"id":"wrong","title":"Bad","status":"in_review"},
            {"id":"$a","title":"Last","status":"backlog","attempt_state":"needs_you","attempt_unreported":true},
            {"id":"$b","title":"Second","status":"backlog","attempt_state":"running","project_id":"p"},
            {"id":"$c","title":"First","status":"in_review","attempt_state":"ready_for_review"}]}""")
        val projects = JSONArray("""[{"project_id":"p","name":"App","workspace":"Work"}]""")
        val tasks = parseTasks(board, projects, "Work")
        assertEquals(listOf("In review/First/Work", "To do/Second/App", "To do/Last/Work"),
            tasks.cards.map { "${it.lane}/${it.title}/${it.project}" })
        assertEquals(listOf(null, Tier.WORKING, null), tasks.cards.map { it.mark })
        assertTrue(tasks.cards.first().review && tasks.unreadable)
        assertThrows(IllegalArgumentException::class.java) { parseTasks(board, projects, "Other") }
    }

    @Test fun usageRequiresMatchingWorkspaceAndNonnegativeCounts() {
        val stats = JSONObject("""{"workspace":"Work","today":{"messages_sent":42,"chats_opened":3,"tasks_completed":0,
            "chats_archived":1,"projects_worked_on":2,"avg_messages_sent_30d":35.5,"avg_chats_opened_30d":null}}""")
        val rows = parseUsage(stats, "Work")
        assertEquals(UsageRow("Messages sent", 42, 35.5), rows[0])
        assertNull(rows[1].average)
        assertThrows(IllegalArgumentException::class.java) { parseUsage(stats, "Other") }
        stats.getJSONObject("today").put("tasks_completed", -1)
        assertThrows(IllegalArgumentException::class.java) { parseUsage(stats, "Work") }
    }
}
