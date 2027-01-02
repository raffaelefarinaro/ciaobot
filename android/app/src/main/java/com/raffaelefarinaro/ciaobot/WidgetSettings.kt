package com.raffaelefarinaro.ciaobot

import android.app.Activity
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** What one placed widget shows. Null follows the server open in the app, or its first workspace. */
internal data class WidgetChoice(val server: String? = null, val workspace: String? = null) {
    /** The paired server to show; null when the chosen one was forgotten or none is open. */
    fun origin(paired: List<String>, active: String?) = if (server == null) active else server.takeIf { it in paired }
}

internal object WidgetChoices {
    private fun prefs(context: Context) = context.getSharedPreferences("widget-choices", Context.MODE_PRIVATE)

    fun get(context: Context, id: Int) =
        WidgetChoice(prefs(context).getString("$id.server", null), prefs(context).getString("$id.workspace", null))

    fun set(context: Context, id: Int, choice: WidgetChoice) {
        // Written at once: the redraw may run in a new process.
        prefs(context).edit().putString("$id.server", choice.server).putString("$id.workspace", choice.workspace).commit()
    }

    fun remove(context: Context, ids: IntArray) {
        val edit = prefs(context).edit()
        for (id in ids) edit.remove("$id.server").remove("$id.workspace")
        edit.apply()
    }
}

/** The launcher opens this from a widget's own settings button, like Edit Widget on iOS. */
class WidgetSettingsActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        val provider = AppWidgetManager.getInstance(this).getAppWidgetInfo(id)?.provider
        if (provider == null || provider.packageName != packageName) return finish()
        // Before Android 12 the launcher asks on placement. Leaving keeps the widget with its defaults.
        setResult(Activity.RESULT_OK, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id))
        enableEdgeToEdge()
        val board = provider.className in listOf(TasksWidget::class.java.name, UsageWidget::class.java.name, RemainingWidget::class.java.name)
        setContent {
            CiaoTheme {
                val title = when (provider.className) {
                    TasksWidget::class.java.name -> tr("Ciaobot Tasks")
                    UsageWidget::class.java.name -> tr("Ciaobot Usage")
                    RemainingWidget::class.java.name -> tr("Usage remaining")
                    QuickActionsWidget::class.java.name -> tr("Quick Actions")
                    else -> tr("Ciaobot Chats")
                }
                WidgetSettings(title, Servers.origins(this), Servers.active(this), WidgetChoices.get(this, id), board,
                    { server -> withContext(Dispatchers.IO) { ShareDelivery.signedIn(server).workspaces() } }) { choice ->
                    WidgetChoices.set(this, id, choice)
                    finish()
                }
            }
        }
    }

    // Also covers leaving without a change: older launchers draw a new widget only after this.
    override fun onStop() {
        super.onStop()
        if (Servers.supported) {
            Updates.start(this)
            Updates.refresh(this)
        }
    }

    companion object {
        // Without CLEAR_TASK, Android brings back settings left open for another widget: only the extra differs.
        fun intent(context: Context, id: Int): PendingIntent = PendingIntent.getActivity(context, id,
            Intent(context, WidgetSettingsActivity::class.java).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
}

@Composable
internal fun WidgetSettings(
    title: String, servers: List<String>, active: String?, saved: WidgetChoice, board: Boolean,
    load: suspend (String) -> List<String>, save: (WidgetChoice) -> Unit
) {
    var server by rememberSaveable { mutableStateOf(saved.server) }
    var workspace by rememberSaveable { mutableStateOf(saved.workspace) }
    var attempt by remember { mutableIntStateOf(0) }
    var workspaces by remember { mutableStateOf<List<String>?>(null) }
    var problem by remember { mutableStateOf<String?>(null) }
    val origin = WidgetChoice(server).origin(servers, active)
    if (board) LaunchedEffect(origin, attempt) {
        workspaces = null
        problem = null
        if (origin == null) return@LaunchedEffect
        try {
            workspaces = load(origin)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            problem = (e as? ShareProblem)?.explanation ?: tr("Couldn’t load workspaces.")
        }
    }
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(Modifier.safeDrawingPadding().widthIn(max = 480.dp).verticalScroll(rememberScrollState()).padding(24.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f).semantics { heading() },
                    style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
                TextButton({ save(WidgetChoice(server, workspace)) }) { Text(tr("Done")) }
            }
            Choices(tr("Server"), buildList {
                add(null to tr("Current server"))
                servers.forEach { add(it to serverLabel(it)) }
                server?.takeIf { it !in servers }?.let { add(it to tr("Forgotten server")) }
            }, server) {
                if (it != server) workspace = null
                server = it
            }
            if (board && origin != null) {
                // A saved workspace stays selected while the list loads or when it is missing from it.
                val names = (workspaces.orEmpty() + listOfNotNull(workspace)).distinct()
                Choices(tr("Workspace"), listOf(null to tr("First workspace")) + names.map { it to displayText(it) }, workspace) {
                    workspace = it
                }
                val note = problem ?: if (workspaces == null) tr("Loading workspaces…") else null
                if (note != null) Text(note, Modifier.padding(vertical = 8.dp), color = if (problem == null)
                    MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error)
                if (problem != null) TextButton({ attempt++ }) { Text(tr("Retry")) }
            }
        }
    }
}

@Composable
private fun Choices(label: String, options: List<Pair<String?, String>>, selected: String?, choose: (String?) -> Unit) {
    Text(label, Modifier.padding(top = 24.dp, bottom = 4.dp).semantics { heading() },
        style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    Column(Modifier.selectableGroup()) {
        for ((value, name) in options) {
            Row(Modifier.fillMaxWidth().heightIn(min = 52.dp)
                .selectable(value == selected, role = Role.RadioButton) { choose(value) },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                RadioButton(value == selected, null)
                Text(name, Modifier.weight(1f))
            }
        }
    }
}
