package com.raffaelefarinaro.ciaobot

import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONObject

internal data class ShareProject(val id: String, val label: String, val general: Boolean)
internal data class ShareUpload(val name: String, val mime: String, val file: File)
internal class ShareProblem(val explanation: String) : IOException(explanation)
internal class ShareUnconfirmed(val chat: String) : IOException()

private val shareClient = OkHttpClient.Builder()
    .followRedirects(false) // The session and uploads belong to this origin only.
    .retryOnConnectionFailure(false)
    .callTimeout(60, TimeUnit.SECONDS)
    .build()

private fun JSONObject.body() = toString().toRequestBody("application/json".toMediaType())

// OkHttp can otherwise replay even a POST on a 503 with Retry-After: 0.
private class OneShot(private val body: RequestBody) : RequestBody() {
    override fun contentType() = body.contentType()
    override fun contentLength() = body.contentLength()
    override fun writeTo(sink: BufferedSink) = body.writeTo(sink)
    override fun isOneShot() = true
}

internal class ShareDelivery(
    private val origin: String,
    private val cookie: String,
    private val client: OkHttpClient = shareClient,
) {
    private fun request(path: String, body: RequestBody? = null, promptChat: String? = null): String {
        val url = origin.toHttpUrl().newBuilder().encodedPath("/api/$path").build()
        val request = Request.Builder().url(url).header("Cookie", cookie)
            .header("Accept", "application/json")
        if (body != null) request.post(OneShot(body))
        // The engine closes idle connections. A read may retry on a new one; a write never repeats.
        val http = if (body == null) client.newBuilder().retryOnConnectionFailure(true).build() else client
        return http.newCall(request.build()).execute().use {
            if (promptChat != null && !it.isSuccessful && (it.code !in 400..499 || it.code == 408)) {
                throw ShareUnconfirmed(promptChat)
            }
            when (it.code) {
                401, 403 -> throw ShareProblem(tr("Sign in to this server in Ciaobot and try again."))
                413 -> throw ShareProblem(tr("The upload is too large for this server."))
            }
            if (!it.isSuccessful) throw ShareProblem(tr("The server refused the request ({code}).", "code" to it.code))
            it.body?.string() ?: throw IOException()
        }
    }

    fun workspaces(): List<String> {
        val rows = JSONObject(request("workspaces")).getJSONArray("workspaces")
        return (0 until rows.length()).map { rows.getJSONObject(it).getString("name") }.filter { it.isNotBlank() }
    }

    companion object {
        fun signedIn(server: String) = ShareDelivery(server,
            Servers.cookie(server) ?: throw ShareProblem(tr("Sign in to this server in Ciaobot first.")))
    }

    fun projects(): List<ShareProject> {
        val rows = JSONArray(request("projects"))
        return buildList {
            for (i in 0 until rows.length()) {
                val row = rows.getJSONObject(i)
                if (row.optBoolean("is_system")) continue
                val name = row.getString("name")
                val workspace = row.optString("workspace")
                val label = if (workspace.isBlank()) name else "$workspace / $name"
                add(ShareProject(row.getString("project_id"), label, row.optBoolean("is_auto") && name == "General"))
            }
        }
    }

    fun create(project: ShareProject, title: String): String {
        val id = origin.toHttpUrl().newBuilder().addPathSegment(project.id).build().encodedPathSegments.last()
        require(id.isNotBlank())
        val result = request("projects/$id/chats", JSONObject().put("title", title).body())
        return JSONObject(result).getString("chat_id").also { require(it.matches(Regex("[a-zA-Z0-9_-]{1,200}"))) }
    }

    fun send(chat: String, message: String, uploads: List<ShareUpload>) {
        val images = JSONArray()
        val files = mutableListOf<String>()
        // One file per request keeps each body within the engine's route limit.
        for (upload in uploads) {
            val image = upload.mime.startsWith("image/")
            val route = if (image) "images" else "attachments"
            val body = MultipartBody.Builder().setType(MultipartBody.FORM)
                .addFormDataPart("file0", upload.name, upload.file.asRequestBody(upload.mime.toMediaType()))
                .build()
            val result = request("chats/$chat/$route", body)
            val failure = ShareProblem(tr("Couldn’t attach {name}. Retry or remove it.", "name" to upload.name))
            val file = if (image) {
                val row = JSONArray(result).optJSONObject(0) ?: throw failure
                if (!row.isNull("error")) throw failure
                val ref = row.opt("ref") as? String
                if (!ref.isNullOrBlank()) {
                    images.put(ref)
                    continue
                }
                row.optJSONObject("file_ref")
            } else {
                val response = JSONObject(result)
                if ((response.optJSONArray("errors")?.length() ?: 0) > 0) throw failure
                response.optJSONArray("file_refs")?.optJSONObject(0)
            }
            val ref = file?.opt("ref") as? String ?: throw failure
            if (!ref.matches(Regex("drop_[0-9a-f]{32}"))) throw failure
            files += "- ${upload.name}: ciao-drop:$ref"
        }
        val prompt = sharePrompt(message, files, images.length())
        val body = JSONObject().put("prompt", prompt).put("images", images).body()
        try {
            val result = JSONObject(request("chats/$chat/prompt", body, promptChat = chat))
            if (!result.optBoolean("ok") || result.optString("chat_id", chat) != chat) throw ShareUnconfirmed(chat)
        } catch (e: ShareProblem) {
            throw e
        } catch (_: Exception) {
            throw ShareUnconfirmed(chat)
        }
    }
}

internal fun sharePrompt(message: String, files: List<String>, imageCount: Int): String {
    val sections = mutableListOf<String>()
    if (message.isNotBlank()) sections += message.trim()
    if (files.isNotEmpty()) sections += "Attached files:\n" + files.joinToString("\n")
    if (sections.isEmpty()) {
        require(imageCount > 0)
        return if (imageCount == 1) "Here is an image." else "Here are some images."
    }
    return sections.joinToString("\n\n")
}
