package com.raffaelefarinaro.ciaobot

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.app.NotificationManagerCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.launch

// Never forward caller-supplied extras, URIs or grants from an exported activity.
class LauncherActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startActivity(Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            when (this@LauncherActivity.intent.action) {
                "$packageName.TASKS" -> putExtra("path", "/tasks")
                "$packageName.SERVERS" -> putExtra("servers", true)
            }
        })
        finish()
    }
}

class MainActivity : ComponentActivity() {
    private var request by mutableStateOf<Intent?>(null)
    private var notifications by mutableStateOf(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) request = intent
        setContent {
            CiaoTheme {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.safeDrawingPadding().imePadding()) {
                        if (Servers.supported) CompanionScreen()
                        else Text(tr("Update Android System WebView to connect securely to Ciaobot."), Modifier.padding(32.dp))
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        request = intent
    }

    override fun onResume() {
        super.onResume()
        notifications = NotificationManagerCompat.from(this).areNotificationsEnabled()
    }

    @Composable
    private fun CompanionScreen() {
        var current by remember { mutableStateOf(Servers.active(this)) }
        var path by rememberSaveable { mutableStateOf<String?>(null) }
        var revision by remember { mutableIntStateOf(0) }
        var quick by remember { mutableStateOf<QuickLaunch?>(null) }
        var choosing by rememberSaveable { mutableStateOf(current == null) }
        var known by remember { mutableStateOf(Servers.origins(this)) }
        val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
            notifications = it
            if (it) Updates.refresh(this)
        }
        fun select(origin: String, route: String? = null) {
            Servers.select(this, origin)
            known = Servers.origins(this)
            if (origin != current || route != null) {
                // A pending quick action belongs to the server it was tapped for.
                quick = null
                current = origin
                path = route
                revision++
            }
            choosing = false
            Updates.start(this)
        }
        LaunchedEffect(request) {
            val launch = request ?: return@LaunchedEffect
            val target = launch.getStringExtra("origin") ?: current
            quick = null
            val action = quickLaunch(launch)
            if (launch.getBooleanExtra("servers", false)) choosing = true
            else if (action != null && target != null && target in known) {
                select(target)
                quick = action
            }
            else if (target != null && target in known && (launch.hasExtra("path") || launch.hasExtra("origin"))) {
                select(target, launch.getStringExtra("path"))
            }
            request = null
        }
        current?.let { origin ->
            key(origin, revision) {
                Browser(this, origin, ServerAddress.destination(origin, path), choosing,
                    quick, { quick = null }) { choosing = true }
            }
        }
        if (choosing || current == null) {
            BackHandler(enabled = current != null) { choosing = false }
            ServerPicker(known, current, notifications, { select(it) }, { origin ->
                Servers.forget(this, origin)
                known = Servers.origins(this)
                if (current == origin) current = null
                Updates.refresh(this)
            }, {
                if (!notifications && Build.VERSION.SDK_INT >= 33 &&
                    !getPreferences(MODE_PRIVATE).getBoolean("asked", false)) {
                    getPreferences(MODE_PRIVATE).edit().putBoolean("asked", true).apply()
                    permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                } else {
                    startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
                }
            })
        }
    }
}

@Composable
fun CiaoTheme(content: @Composable () -> Unit) {
    val background = colorResource(R.color.ciao_background)
    val text = colorResource(R.color.ciao_text)
    val base = if (isSystemInDarkTheme()) darkColorScheme(
        onPrimary = background, surface = background, error = Color(0xffff7f75)
    ) else lightColorScheme(onPrimary = Color.White, surface = Color.White)
    val colors = base.copy(
        primary = colorResource(R.color.ciao_primary), background = background,
        onBackground = text, onSurface = text, onSurfaceVariant = colorResource(R.color.ciao_secondary_text)
    )
    MaterialTheme(colorScheme = colors, content = content)
}

@Composable
private fun ServerPicker(
    known: List<String>, current: String?, notifications: Boolean,
    select: (String) -> Unit, forget: (String) -> Unit, notificationSettings: () -> Unit
) {
    var adding by rememberSaveable { mutableStateOf(false) }
    var address by rememberSaveable { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var checking by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val scanner = rememberLauncherForActivityResult(ScanContract()) { result ->
        result.contents?.let {
            adding = true
            address = ServerAddress.parse(it, scanned = true).orEmpty()
            error = if (address.isEmpty()) tr("Scan the server QR code shown in Ciaobot Settings.") else null
        }
        if (result.originalIntent?.getBooleanExtra("MISSING_CAMERA_PERMISSION", false) == true) {
            adding = true
            error = tr("Allow camera access to scan, or enter the address below.")
        }
    }
    fun scan() {
        scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setBeepEnabled(false).setPrompt(tr("Scan the QR code on your computer")))
    }
    if (!adding && known.isEmpty()) {
        Welcome(::scan) { adding = true }
        return
    }
    fun cancel() {
        error = null
        address = ""
        adding = false
    }
    BackHandler(enabled = adding) { if (!checking) cancel() }
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Box(Modifier.verticalScroll(rememberScrollState()), contentAlignment = Alignment.Center) {
            Column(Modifier.widthIn(max = 480.dp).fillMaxWidth().padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (!adding) {
                    Text(tr("Servers"), style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
                    known.forEach { origin ->
                        ListItem(
                            headlineContent = { Text(origin) },
                            supportingContent = if (origin == current) {{ Text(tr("Connected server")) }} else null,
                            trailingContent = { TextButton({ removing = origin }, enabled = !checking) { Text(tr("Forget")) } },
                            modifier = Modifier.clickable(enabled = !checking) { select(origin) }
                        )
                    }
                    TextButton(notificationSettings) { Text(if (notifications) tr("Notification settings") else tr("Enable notifications")) }
                    Button({ adding = true }, Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text(tr("Add Server")) }
                    if (current != null) TextButton({ select(current) }, Modifier.align(Alignment.CenterHorizontally)) { Text(tr("Done")) }
                    return@Column
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(tr("Add Server"), Modifier.weight(1f), style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.Bold)
                    TextButton(::cancel, enabled = !checking) { Text(tr("Cancel")) }
                }
                val focus = remember { FocusRequester() }
                LaunchedEffect(Unit) { if (address.isEmpty()) focus.requestFocus() }
                OutlinedTextField(address, { address = it; error = null }, Modifier.fillMaxWidth().focusRequester(focus),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                    enabled = !checking, singleLine = true, label = { Text(tr("Server address")) },
                    placeholder = { Text("https://computer.example.ts.net") }, isError = error != null)
                if (address.trim().startsWith("http://", true)) {
                    Text(tr("HTTP is unencrypted. Only connect on a network you trust."), color = MaterialTheme.colorScheme.error)
                }
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Button({
                    val origin = ServerAddress.parse(address)
                    if (origin == null) {
                        error = tr("Use the HTTPS address shown in Devices & access. Check that Tailscale is connected.")
                    } else {
                        checking = true
                        error = null
                        scope.launch {
                            error = Servers.probe(origin)
                            checking = false
                            if (error == null) select(origin)
                        }
                    }
                }, Modifier.fillMaxWidth().heightIn(min = 52.dp), enabled = address.isNotBlank() && !checking) {
                    Text(if (checking) tr("Checking server…") else tr("Connect"))
                }
                TextButton(::scan, Modifier.align(Alignment.CenterHorizontally), enabled = !checking) { Text(tr("Scan QR Code")) }
            }
        }
    }
    removing?.let { origin ->
        AlertDialog(onDismissRequest = { removing = null }, title = { Text(tr("Forget server?")) },
            text = { Text(tr("Remove {server} and its sign-in from this device. Chats on your computer will stay there.", "server" to origin)) },
            confirmButton = { TextButton({ removing = null; forget(origin) }) { Text(tr("Forget")) } },
            dismissButton = { TextButton({ removing = null }) { Text(tr("Cancel")) } })
    }
}
