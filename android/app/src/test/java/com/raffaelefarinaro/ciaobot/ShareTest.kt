package com.raffaelefarinaro.ciaobot

import java.io.ByteArrayOutputStream
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ShareTest {
    @get:Rule val temp = TemporaryFolder()
    private val calls = mutableListOf<Request>()

    private fun api(vararg replies: String, status: Int = 200): ShareDelivery {
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            assertEquals("ciao_session=test", request.header("Cookie"))
            assertEquals("example.invalid", request.url.host)
            calls.add(request)
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status).message("Test")
                .body(replies[calls.lastIndex].toResponseBody()).build()
        }.build()
        return ShareDelivery("https://example.invalid", "ciao_session=test", client)
    }

    @Test fun refusesTouchesUnderOrBesideAnotherAppsWindow() {
        assertFalse(obscured(0))
        assertTrue(obscured(android.view.MotionEvent.FLAG_WINDOW_IS_OBSCURED))
        assertTrue(obscured(android.view.MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED))
    }

    @Test fun reviewOnlyLoadsNonSystemProjects() {
        val api = api("""[{"is_system":true},{"project_id":"p","workspace":"Personal","name":"General","is_auto":true}]""")
        assertEquals(listOf(ShareProject("p", "Personal / General", true)), api.projects())
        assertEquals("GET", calls.single().method)
        assertEquals("/api/projects", calls.single().url.encodedPath)
    }

    @Test fun mixedShareIncludesEveryReferenceInOnePrompt() {
        val ref = "drop_" + "a".repeat(32)
        val api = api("""{"chat_id":"chat-1"}""", """[{"ref":"image.png"}]""",
            """{"file_refs":[{"ref":"$ref"}],"errors":[]}""", """{"ok":true}""")
        val chat = api.create(ShareProject("a/b", "General", true), "Share")
        api.send(chat, "https://example.org", listOf(
            ShareUpload("photo.png", "image/png", temp.newFile()),
            ShareUpload("doc.txt", "text/plain", temp.newFile()),
        ))
        assertEquals(listOf("/api/projects/a%2Fb/chats", "/api/chats/chat-1/images",
            "/api/chats/chat-1/attachments", "/api/chats/chat-1/prompt"), calls.map { it.url.encodedPath })
        val buffer = Buffer()
        calls.last().body!!.writeTo(buffer)
        val payload = JSONObject(buffer.readUtf8())
        assertEquals("image.png", payload.getJSONArray("images").getString(0))
        assertEquals("https://example.org\n\nAttached files:\n- doc.txt: ciao-drop:$ref", payload.getString("prompt"))
    }

    @Test fun refusedOrMissingUploadStopsBeforePrompt() {
        for (reply in listOf("""{"file_refs":[]}""", """{"errors":[{"error":"failed"}]}""")) {
            calls.clear()
            val api = api(reply)
            assertThrows(ShareProblem::class.java) {
                api.send("chat", "note", listOf(ShareUpload("doc", "text/plain", temp.newFile())))
            }
            assertEquals("/api/chats/chat/attachments", calls.single().url.encodedPath)
        }
    }

    @Test fun streamLimitAppliesBeforeWritingExcessBytes() {
        val out = ByteArrayOutputStream()
        val bytes = ByteArray(DEFAULT_BUFFER_SIZE)
        assertThrows(ShareProblem::class.java) {
            copyShare((bytes + 1.toByte()).inputStream(), out, bytes.size)
        }
        assertArrayEquals(bytes, out.toByteArray())
        assertEquals("photo___x.jpg", shareName("../dir\\photo\r\n\"x.jpg"))
    }

    @Test fun imageOnlyPromptAndEmptyShare() {
        assertEquals("Here is an image.", sharePrompt(" ", emptyList(), 1))
        assertThrows(IllegalArgumentException::class.java) { sharePrompt("", emptyList(), 0) }
    }

    @Test fun ambiguousPromptIsNeverReplayedAndIdentifiesChat() {
        for (status in listOf(200, 408, 502, 503)) {
            calls.clear()
            val api = api("incomplete", status = status)
            val error = assertThrows(ShareUnconfirmed::class.java) { api.send("chat-2", "note", emptyList()) }
            assertEquals("chat-2", error.chat)
            assertTrue(calls.single().body!!.isOneShot())
        }
    }

    @Test fun aggregateLimitAndCleanupIncludeTranscodedSize() {
        val budget = ShareBudget(10)
        fun snapshot(size: Int, expand: Int = 0) =
            budget.snapshot(temp.root, { ByteArray(size).inputStream() }) { file ->
                file.appendBytes(ByteArray(expand))
                ShareItem("test", ShareUpload("test", "text/plain", file))
            }
        val first = snapshot(5, 2)
        assertThrows(ShareProblem::class.java) { snapshot(4) }
        assertThrows(ShareProblem::class.java) { snapshot(3, 1) }
        assertEquals(listOf(first.upload!!.file), temp.root.listFiles()!!.toList())
        snapshot(3)
        assertThrows(ShareProblem::class.java) { snapshot(1) }
        assertEquals(2, temp.root.listFiles()!!.size)
    }
}
