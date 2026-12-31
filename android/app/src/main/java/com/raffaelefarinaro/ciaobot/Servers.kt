package com.raffaelefarinaro.ciaobot

import android.app.Application
import android.content.Context
import android.content.res.Configuration
import android.webkit.CookieManager
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

class CompanionApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Language.load(this)
        // The OS can kill a share task before its ViewModel runs onCleared.
        cacheDir.listFiles()?.filter { it.name.startsWith("share-") && it.isDirectory }
            ?.forEach { it.deleteRecursively() }
        Servers.initialize(this)
        if (Servers.supported) Updates.start(this)
    }

    // The phone's languages changed while the app follows them.
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (Language.load(this) && Servers.supported) Updates.languageChanged(this)
    }
}

object Servers {
    private fun prefs(context: Context) = context.getSharedPreferences("servers", Context.MODE_PRIVATE)
    private val jars = ConcurrentHashMap<String, CookieManager>()
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(10, TimeUnit.SECONDS).build()
    val supported get() = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

    fun origins(context: Context) = prefs(context).all.keys.filter { ServerAddress.parse(it) == it }.sorted()
    fun active(context: Context) = prefs(context).getString("active", null)?.takeIf { it in origins(context) }
    fun profile(context: Context, origin: String) = requireNotNull(prefs(context).getString(origin, null))

    fun initialize(context: Context) {
        if (!supported) return
        val store = ProfileStore.getInstance()
        val saved = origins(context).associateWith { profile(context, it) }
        // Loaded profiles can only be deleted after a process restart.
        store.allProfileNames.filter { it.startsWith("ciao-") && it !in saved.values }
            .forEach { store.deleteProfile(it) }
        saved.forEach { (origin, name) -> jars[origin] = store.getOrCreateProfile(name).cookieManager }
    }

    fun select(context: Context, origin: String) {
        require(ServerAddress.parse(origin) == origin)
        val name = prefs(context).getString(origin, null) ?: "ciao-${UUID.randomUUID()}"
        jars[origin] = ProfileStore.getInstance().getOrCreateProfile(name).cookieManager
        prefs(context).edit().putString(origin, name).putString("active", origin).apply()
    }

    fun forget(context: Context, origin: String) {
        jars.remove(origin)?.removeAllCookies(null)
        val edit = prefs(context).edit().remove(origin)
        if (active(context) == origin) edit.remove("active")
        edit.apply()
    }

    fun cookie(origin: String): String? = jars[origin]?.getCookie("$origin/")?.split(';')
        ?.map { it.trim() }?.singleOrNull { it.startsWith("ciao_session=") && it.substringAfter('=').isNotBlank() }

    fun flush(origin: String) = jars[origin]?.flush()

    suspend fun probe(origin: String): String? = withContext(Dispatchers.IO) {
        val request = Request.Builder().url("$origin/api/startup-status").build()
        try {
            client.newCall(request).execute().use { response ->
                val status = runCatching { JSONObject(response.peekBody(65536).string()) }.getOrNull()
                if (response.code == 200 && status != null &&
                    (status.has("phases") || status.has("overall_ready"))) null
                else tr("This address didn’t return Ciaobot’s startup status. Check the address on your computer.")
            }
        } catch (_: javax.net.ssl.SSLException) {
            tr("Android couldn’t verify this server’s certificate. Check its HTTPS address.")
        } catch (_: java.io.IOException) {
            tr("Can’t reach Ciaobot. Check that your computer is awake and connected to the same network or Tailscale.")
        }
    }
}
