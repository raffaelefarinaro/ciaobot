package com.raffaelefarinaro.ciaobot

import android.content.res.Configuration
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.webkit.ProfileStore
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CompanionTest {
    @get:Rule val screen = createAndroidComposeRule<MainActivity>()

    @Test fun webViewReportsPhoneColorScheme() {
        val result = CompletableFuture<String>()
        val activity = screen.activity
        val night = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        val view = screen.runOnIdle {
            WebView(activity).apply {
                settings.javaScriptEnabled = true
                webViewClient = object : WebViewClient() {
                    override fun onPageFinished(view: WebView, url: String) {
                        view.evaluateJavascript("matchMedia('(prefers-color-scheme: dark)').matches") {
                            result.complete(it)
                        }
                    }
                }
                loadData("<!doctype html><title>Theme</title>", "text/html", "UTF-8")
            }
        }
        try {
            assertEquals((night == Configuration.UI_MODE_NIGHT_YES).toString(), result.get(10, TimeUnit.SECONDS))
        } finally {
            screen.runOnIdle { view.destroy() }
        }
    }

    @Test fun invalidAddressCannotBeSaved() {
        check(Servers.origins(screen.activity).isEmpty()) { "Run on a fresh disposable emulator" }
        screen.onNodeWithText("Your Ciaobot, in your pocket.").assertIsDisplayed()
        screen.onNodeWithText("Scan QR Code").assertIsDisplayed()
        screen.onNode(hasSetTextAction()).assertDoesNotExist()
        screen.onNodeWithText("Enter Address").performClick()
        screen.onNodeWithText("Connect").assertIsNotEnabled()
        screen.onNode(hasSetTextAction()).performTextInput("http://example.org")
        screen.onNodeWithText("Connect").performScrollTo().performClick()
        screen.onNodeWithText("Use the HTTPS address", substring = true).assertExists()
        assertTrue(Servers.origins(screen.activity).isEmpty())
    }

    @Test fun sameHostnameHasIndependentSessionsAcrossPorts() {
        val host = "${UUID.randomUUID()}.invalid"
        val first = "https://$host"
        val second = "$first:8443"
        screen.runOnIdle {
            val context = screen.activity
            check(Servers.origins(context).isEmpty()) { "Run on a fresh disposable emulator" }
            try {
                Servers.select(context, first)
                val jar = ProfileStore.getInstance().getOrCreateProfile(Servers.profile(context, first)).cookieManager
                jar.setCookie(first, "ciao_session=fixture; Path=/; Secure; HttpOnly")
                Servers.select(context, second)
                assertEquals("ciao_session=fixture", Servers.cookie(first))
                assertNull(Servers.cookie(second))
                Servers.forget(context, first)
                assertNull(Servers.cookie(first))
                assertEquals(second, Servers.active(context))
            } finally {
                Servers.forget(context, first)
                Servers.forget(context, second)
            }
        }
    }
}
