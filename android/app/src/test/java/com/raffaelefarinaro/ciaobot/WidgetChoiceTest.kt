package com.raffaelefarinaro.ciaobot

import org.junit.Assert.*
import org.junit.Test

class WidgetChoiceTest {
    private val paired = listOf("https://a.example", "https://b.example")

    @Test fun followsTheOpenServerUntilOneIsChosen() {
        assertEquals(paired[0], WidgetChoice().origin(paired, paired[0]))
        assertNull(WidgetChoice().origin(emptyList(), null))
        assertEquals(paired[1], WidgetChoice(paired[1]).origin(paired, paired[0]))
    }

    @Test fun neverReplacesAForgottenServerWithAnother() {
        assertNull(WidgetChoice("https://gone.example").origin(paired, paired[0]))
    }
}
