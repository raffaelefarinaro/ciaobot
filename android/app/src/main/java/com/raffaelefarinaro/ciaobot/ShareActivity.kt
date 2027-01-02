package com.raffaelefarinaro.ciaobot

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.MotionEvent
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class ShareActivity : ComponentActivity() {
    private val review by viewModels<ShareReview>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) {
            finish()
            return
        }
        if (Build.VERSION.SDK_INT >= 31) window.setHideOverlayWindows(true)
        enableEdgeToEdge()
        review.load(applicationContext, intent)
        setContent {
            CiaoTheme {
                BackHandler(enabled = review.sending) {}
                ShareForm(review, ::finish) { chat ->
                    startActivity(Intent(this, MainActivity::class.java).apply {
                        putExtra("origin", review.origin)
                        putExtra("path", "/chat/$chat")
                    })
                    finish()
                }
            }
        }
    }

    // Any app can open this screen with its own text, then cover all but Send to lure a tap.
    // View.filterTouchesWhenObscured misses a window that leaves the button itself uncovered.
    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (!obscured(event.flags)) return super.dispatchTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            Toast.makeText(this, tr("Another app is drawing over Ciaobot. Close it, then try again."), Toast.LENGTH_LONG).show()
        }
        return true
    }
}

internal fun obscured(flags: Int) =
    flags and (MotionEvent.FLAG_WINDOW_IS_OBSCURED or MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED) != 0

// Retain the reviewed bytes, edits and in-flight delivery across configuration changes.
internal class ShareReview : ViewModel() {
    private var directory: File? = null
    private var lookup: Job? = null
    private val chats = mutableMapOf<Pair<String, String>, String>()
    var servers = emptyList<String>()
    var origin by mutableStateOf("")
    var projects by mutableStateOf(emptyList<ShareProject>())
    var project by mutableStateOf<ShareProject?>(null)
    var destinationError by mutableStateOf<String?>(null)
    var loading by mutableStateOf(true)
    var readError by mutableStateOf<String?>(null)
    var message by mutableStateOf("")
    var items by mutableStateOf(emptyList<ShareItem>())
    var sending by mutableStateOf(false)
    var finishedChat by mutableStateOf<String?>(null)
    var unconfirmed by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)

    val canSend get() = !loading && readError == null && !sending && finishedChat == null && project != null &&
        items.all { it.upload != null } && (items.isNotEmpty() || message.isNotBlank())

    fun load(context: Context, intent: Intent) {
        if (directory != null) return
        val folder = File(context.cacheDir, "share-${UUID.randomUUID()}")
        directory = folder
        servers = Servers.origins(context)
        (Servers.active(context) ?: servers.firstOrNull())?.let(::selectServer)
        viewModelScope.launch {
            try {
                val draft = withContext(Dispatchers.IO) {
                    // Recover abandoned snapshots after Android killed a previous process.
                    val cutoff = System.currentTimeMillis() - 86_400_000L
                    context.cacheDir.listFiles()?.filter {
                        it.name.startsWith("share-") && it.isDirectory && it.lastModified() < cutoff
                    }?.forEach { it.deleteRecursively() }
                    check(folder.mkdir())
                    readShare(context, intent, folder)
                }
                message = draft.text
                items = draft.items
                if (message.isBlank() && items.isEmpty()) readError = tr("No text or files to share.")
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                readError = tr("Couldn’t read this share. Try fewer items or shorter text.")
            } finally {
                loading = false
            }
        }
    }

    fun selectServer(server: String) {
        if (sending || server !in servers) return
        lookup?.cancel()
        origin = server
        projects = emptyList()
        project = null
        destinationError = null
        lookup = viewModelScope.launch {
            try {
                val api = ShareDelivery.signedIn(server)
                projects = withContext(Dispatchers.IO) { api.projects() }
                project = projects.firstOrNull { it.general } ?: projects.firstOrNull()
                if (project == null) destinationError = tr("No projects available on this server.")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ensureActive()
                destinationError = (e as? ShareProblem)?.explanation ?: tr("Couldn’t load projects.")
            }
        }
    }

    fun send() {
        if (!canSend) return
        val target = project ?: return
        val key = origin to target.id
        val uploads = items.map { requireNotNull(it.upload) }
        val text = message.trim()
        val title = (text.ifBlank { uploads.first().name }).lineSequence().first().take(80)
        sending = true
        error = null
        viewModelScope.launch {
            try {
                val api = ShareDelivery.signedIn(key.first)
                val chat = chats[key] ?: withContext(Dispatchers.IO) { api.create(target, title) }
                chats[key] = chat
                withContext(Dispatchers.IO) { api.send(chat, text, uploads) }
                finishedChat = chat
            } catch (e: ShareUnconfirmed) {
                unconfirmed = true
                finishedChat = e.chat
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = (e as? ShareProblem)?.explanation ?: tr("Couldn’t send. Check your connection and retry.")
            } finally {
                sending = false
            }
        }
    }

    override fun onCleared() {
        directory?.deleteRecursively()
    }
}

@Composable
private fun ShareForm(review: ShareReview, close: () -> Unit, open: (String) -> Unit) = with(review) {
    val editable = !sending && finishedChat == null
    Surface(Modifier.fillMaxSize()) {
        Column(
            Modifier.safeDrawingPadding().imePadding().widthIn(max = 620.dp)
                .verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(tr("Share to Ciaobot"), Modifier.weight(1f), style = MaterialTheme.typography.headlineSmall)
                TextButton(close, enabled = !sending) { Text(if (finishedChat == null) tr("Cancel") else tr("Done")) }
            }
            val chat = finishedChat
            if (chat != null) {
                if (unconfirmed) {
                    Text(tr("Delivery unconfirmed"), style = MaterialTheme.typography.titleMedium)
                    Text(tr("The agent may already be running. Open the chat to check before sharing again."))
                } else Text(tr("Sent to {project}.", "project" to project?.label.orEmpty()))
                Button({ open(chat) }) { Text(tr("Open chat")) }
            } else if (servers.isEmpty()) {
                Text(tr("Open Ciaobot and add your server first."))
            } else if (readError != null) {
                Text(readError.orEmpty(), color = MaterialTheme.colorScheme.error)
            } else {
                SharePicker(tr("Server"), origin, servers, editable, { it }, ::selectServer)
                val problem = destinationError
                if (problem != null) {
                    Text(problem, color = MaterialTheme.colorScheme.error)
                    TextButton({ selectServer(origin) }) { Text(tr("Retry")) }
                } else {
                    SharePicker(tr("Project"), project?.label ?: tr("Loading projects…"), projects, editable,
                        { it.label }, { project = it })
                }
                OutlinedTextField(
                    message, { if (it.length <= MAX_TEXT) message = it },
                    Modifier.fillMaxWidth(), enabled = editable && !loading,
                    label = { Text(if (loading) tr("Reading share…") else tr("Message")) },
                    minLines = 3, maxLines = 8,
                )
                items.forEachIndexed { index, item ->
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        item.preview?.let { Image(it.asImageBitmap(), null, Modifier.size(56.dp)) }
                        Column(Modifier.weight(1f)) {
                            Text(item.name)
                            item.problem?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                        }
                        TextButton({
                            item.upload?.file?.delete()
                            items = items.filterIndexed { i, _ -> index != i }
                            error = null
                        }, enabled = editable) { Text(tr("Remove")) }
                    }
                }
                if (items.any { it.problem != null }) Text(tr("Remove unreadable items to send the rest."))
                Text(tr("Starts a new chat. The agent runs on your computer."), style = MaterialTheme.typography.bodyMedium)
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Button(::send, Modifier.fillMaxWidth(), enabled = canSend) {
                    Text(if (sending) tr("Sending…") else tr("Send"))
                }
            }
        }
    }
}

@Composable
private fun <T> SharePicker(
    label: String, selection: String, options: List<T>, enabled: Boolean,
    name: (T) -> String, choose: (T) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        val active = enabled && options.isNotEmpty()
        val scheme = MaterialTheme.colorScheme
        OutlinedButton({ expanded = true }, Modifier.fillMaxWidth(), enabled = active,
            colors = ButtonDefaults.outlinedButtonColors(contentColor = scheme.primary),
            border = BorderStroke(1.dp, if (active) scheme.outline else scheme.onSurface.copy(alpha = .12f))) {
            Text(tr("{label}: {value}", "label" to label, "value" to selection), Modifier.weight(1f))
            Text("▾")
        }
        DropdownMenu(expanded, { expanded = false }) {
            options.forEach { option ->
                DropdownMenuItem({ Text(name(option)) }, { expanded = false; choose(option) })
            }
        }
    }
}
