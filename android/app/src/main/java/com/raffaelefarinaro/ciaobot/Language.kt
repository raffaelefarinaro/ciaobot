package com.raffaelefarinaro.ciaobot

import android.content.Context
import android.icu.text.RelativeDateTimeFormatter
import android.icu.util.ULocale
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.time.Instant
import java.util.Locale

/**
 * The language of native text, as `NativeLanguage.swift` does for iOS and Mac.
 *
 * The PWA owns the choice (Settings → Interface language) and reports it.
 * Without a choice, native text follows the phone's preferred languages. Text
 * Android draws itself (the widget picker, launcher shortcuts) always follows
 * the phone, from `res/values-*`.
 */
internal object Language {
    val supported = listOf("en", "it", "de", "fr", "es", "tr")

    private class Current(val code: String, val locale: Locale, val messages: Map<String, String>)

    // Compose redraws the open screen when this changes.
    private var current by mutableStateOf(Current("en", Locale.ENGLISH, emptyMap()))

    val code get() = current.code
    /** Dates and numbers beside translated text. Keeps the phone's region when its language is the one shown. */
    val locale get() = current.locale

    private fun prefs(context: Context) = context.getSharedPreferences("language", Context.MODE_PRIVATE)

    /** Applies the saved choice, or the phone's languages on Auto. True when the language changed. */
    fun load(context: Context): Boolean {
        val phone = context.resources.configuration.locales.let { list -> (0 until list.size()).map(list::get) }
        val code = prefs(context).getString("choice", null)?.takeIf { it in supported } ?: system(phone)
        val locale = phone.firstOrNull { it.language == code } ?: Locale.forLanguageTag(code)
        val before = current
        if (code == before.code && locale == before.locale) return false
        val messages = if (code == before.code) before.messages else if (code == "en") emptyMap() else
            parseStrings(context.assets.open("$code.lproj/Localizable.strings").bufferedReader().use { it.readText() })
        current = Current(code, locale, messages)
        return code != before.code
    }

    /** Records the page's report, a supported code or "auto". True when native text must be redrawn. */
    fun report(context: Context, value: String): Boolean {
        if (value != "auto" && value !in supported) return false
        // Written at once: a widget may be redrawn by a new process.
        if (prefs(context).getString("choice", null) != value) prefs(context).edit().putString("choice", value).commit()
        return load(context)
    }

    fun system(preferences: List<Locale>) = preferences.firstOrNull { it.language in supported }?.language ?: "en"

    fun text(english: String) = current.messages[english] ?: english

    /** "5 minutes ago", in the app's language rather than the phone's. */
    fun ago(then: Instant, now: Instant): String {
        val minutes = maxOf(0, now.epochSecond - then.epochSecond) / 60
        val (count, unit) = when {
            minutes < 60 -> minutes to RelativeDateTimeFormatter.RelativeUnit.MINUTES
            minutes < 24 * 60 -> minutes / 60 to RelativeDateTimeFormatter.RelativeUnit.HOURS
            else -> minutes / (24 * 60) to RelativeDateTimeFormatter.RelativeUnit.DAYS
        }
        return RelativeDateTimeFormatter.getInstance(ULocale.forLocale(locale))
            .format(count.toDouble(), RelativeDateTimeFormatter.Direction.LAST, unit)
    }
}

private val entry = Regex("""^"((?:[^"\\]|\\.)*)" = "((?:[^"\\]|\\.)*)";$""", RegexOption.MULTILINE)
private val escaped = Regex("""\\(.)""")
private val placeholder = Regex("""\{(\w+)\}""")

/** Apple's format, one entry per line. `tests/test_native_strings.py` checks the files. */
internal fun parseStrings(text: String): Map<String, String> {
    fun plain(raw: String) = if ('\\' !in raw) raw else
        escaped.replace(raw) { if (it.groupValues[1] == "n") "\n" else it.groupValues[1] }
    return entry.findAll(text).associate { plain(it.groupValues[1]) to plain(it.groupValues[2]) }
}

/**
 * Translates [english], a key in `mac/Localization/<language>.lproj/Localizable.strings`,
 * then fills its `{name}` placeholders in one pass. Pass a string literal without
 * Kotlin templates: `tests/test_native_strings.py` checks each one has translations.
 */
internal fun tr(english: String, vararg values: Pair<String, Any>): String {
    val template = Language.text(english)
    if (values.isEmpty()) return template
    val named = values.toMap()
    return placeholder.replace(template) { named[it.groupValues[1]]?.toString() ?: it.value }
}
