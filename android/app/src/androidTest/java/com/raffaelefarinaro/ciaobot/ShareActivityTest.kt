package com.raffaelefarinaro.ciaobot

import android.content.Intent
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.MotionEvent.PointerCoords
import android.view.MotionEvent.PointerProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ShareActivityTest {
    @get:Rule val screen = createEmptyComposeRule()

    @Test fun ignoresTapsWhileAnotherAppDrawsOverTheScreen() {
        val intent = Intent(InstrumentationRegistry.getInstrumentation().targetContext, ShareActivity::class.java)
            .setAction(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "Injected")
        ActivityScenario.launch<ShareActivity>(intent).use { scenario ->
            screen.onNodeWithText("Cancel").assertIsDisplayed()
            val at = screen.onNodeWithText("Cancel").fetchSemanticsNode().boundsInWindow.center
            fun tap(flags: Int): Boolean {
                var closing = false
                scenario.onActivity {
                    val down = SystemClock.uptimeMillis()
                    for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                        val pointer = PointerProperties().apply { toolType = MotionEvent.TOOL_TYPE_FINGER }
                        val point = PointerCoords().apply { x = at.x; y = at.y; pressure = 1f; size = 1f }
                        val event = MotionEvent.obtain(down, down + 20, action, 1, arrayOf(pointer), arrayOf(point),
                            0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, flags)
                        it.window.decorView.dispatchTouchEvent(event)
                        event.recycle()
                    }
                    closing = it.isFinishing
                }
                return closing
            }
            assertEquals(false, tap(MotionEvent.FLAG_WINDOW_IS_OBSCURED))
            assertEquals(false, tap(MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED))
            assertEquals(true, tap(0))
        }
    }
}
