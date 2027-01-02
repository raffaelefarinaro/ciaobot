package com.raffaelefarinaro.ciaobot

import androidx.activity.compose.setContent
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import java.io.IOException
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test

class WidgetSettingsTest {
    @get:Rule val rule = createAndroidComposeRule<MainActivity>()
    private val a = "https://a.example"
    private val b = "https://b.example"
    private var saved: WidgetChoice? = null

    private fun language(choice: String) = rule.activity.runOnUiThread { Language.report(rule.activity, choice) }
    @Before fun english() = language("en")
    @After fun restore() = language("auto")

    private fun show(choice: WidgetChoice, board: Boolean = true, title: String = "Ciaobot Tasks", load: suspend (String) -> List<String> = { listOf("Work", "Home") }) =
        rule.activityRule.scenario.onActivity {
            it.setContent { CiaoTheme { WidgetSettings(title, listOf(a, b), a, choice, board, load) { saved = it } } }
        }

    @Test fun choosesAServerAndOneOfItsWorkspaces() {
        show(WidgetChoice(a, "Work"))
        rule.onNodeWithText("Work").assertIsSelected()
        rule.onNodeWithText("b.example").performClick()
        rule.onNodeWithText("First workspace").assertIsSelected()
        rule.onNodeWithText("Home").performClick()
        rule.onNodeWithText("Done").performClick()
        assertEquals(WidgetChoice(b, "Home"), saved)
    }

    @Test fun keepsAMissingWorkspaceAndAForgottenServerVisible() {
        show(WidgetChoice("https://gone.example", "Old"))
        rule.onNodeWithText("Forgotten server").assertIsSelected()
        rule.onNodeWithText("Workspace").assertDoesNotExist()
        rule.onNodeWithText("Current server").performClick()
        rule.onNodeWithText("Done").performClick()
        assertEquals(WidgetChoice(), saved)
    }

    @Test fun retriesAFailedWorkspaceList() {
        var fail = true
        show(WidgetChoice(workspace = "Old")) { if (fail) throw IOException() else listOf("Work") }
        rule.onNodeWithText("Couldn’t load workspaces.").assertExists()
        rule.onNodeWithText("Old").assertIsSelected()
        fail = false
        rule.onNodeWithText("Retry").performClick()
        rule.onNodeWithText("Work").assertExists()
    }

    @Test fun usageRemainingUsesTheSameChoices() {
        show(WidgetChoice(), title = "Usage remaining")
        rule.onNodeWithText("Usage remaining").assertExists()
        rule.onNodeWithText("First workspace").assertIsSelected()
        rule.onNodeWithText("Home").performClick()
        rule.onNodeWithText("Done").performClick()
        assertEquals(WidgetChoice(workspace = "Home"), saved)
    }

    @Test fun offersNoWorkspaceWhereNoneApplies() {
        show(WidgetChoice(), board = false)
        rule.onNodeWithText("Server").assertExists()
        rule.onNodeWithText("Workspace").assertDoesNotExist()
    }
}
