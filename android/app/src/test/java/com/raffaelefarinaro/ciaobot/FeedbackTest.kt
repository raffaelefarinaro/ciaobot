package com.raffaelefarinaro.ciaobot

import android.view.HapticFeedbackConstants
import org.junit.Assert.*
import org.junit.Test

class FeedbackTest {
    @Test fun actionsMapToNativeFeedback() {
        assertEquals(HapticFeedbackConstants.CONFIRM, feedback("success", 30))
        assertEquals(HapticFeedbackConstants.REJECT, feedback("error", 30))
        assertEquals(HapticFeedbackConstants.GESTURE_END, feedback("send", 34))
        for (sdk in listOf(28, 30, 34, 36)) {
            assertEquals(3, listOf("success", "send", "error").mapNotNull { feedback(it, sdk) }.distinct().size)
            assertNull(feedback("unknown", sdk))
        }
    }
}
