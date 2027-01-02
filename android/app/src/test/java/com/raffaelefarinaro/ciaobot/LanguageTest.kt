package com.raffaelefarinaro.ciaobot

import java.io.File
import java.util.Locale
import org.junit.Assert.*
import org.junit.Test

class LanguageTest {
    @Test fun followsTheFirstSupportedPhoneLanguage() {
        fun first(vararg tags: String) = Language.system(tags.map(Locale::forLanguageTag))
        assertEquals("de", first("ja-JP", "de-CH", "it-CH"))
        assertEquals("tr", first("tr-TR"))
        assertEquals("en", first("ja-JP"))
        assertEquals("en", first())
    }

    @Test fun readsEveryLineOfTheSharedCatalogs() {
        for (language in Language.supported - "en") {
            val text = File("../../mac/Localization/$language.lproj/Localizable.strings").readText()
            assertEquals(language, text.lines().count { it.startsWith("\"") }, parseStrings(text).size)
        }
        assertEquals(mapOf("Say \"hi\"" to "Di’\n\"ciao\" \\o/"), parseStrings("\"Say \\\"hi\\\"\" = \"Di’\\n\\\"ciao\\\" \\\\o/\";"))
    }

    @Test fun fillsPlaceholdersOnce() {
        assertEquals("Sent to {project} \$1.", tr("Sent to {project}.", "project" to "{project} \$1"))
        assertEquals("{label}: 3", tr("{label}: {value}", "value" to 3))
    }
}
