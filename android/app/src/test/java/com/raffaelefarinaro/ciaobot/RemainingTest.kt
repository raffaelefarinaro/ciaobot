package com.raffaelefarinaro.ciaobot

import java.time.Instant
import org.json.JSONException
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class RemainingTest {
    private val now = Instant.parse("2026-12-31T12:00:00Z")

    private fun account(key: String, label: String = "Claude", session: String = "null", weekly: String = "null",
                        fetched: String = "2026-12-31T11:58:00Z", stale: Boolean = false) =
        """{"key":"$key","provider":"claude","label":"$label","session":$session,"weekly":$weekly,"fetched_at":"$fetched","stale":$stale}"""
    private fun window(remaining: Number, resets: String? = null) =
        """{"remaining":$remaining,"resets_at":${resets?.let { "\"$it\"" }}}"""
    private fun parse(selected: String, vararg accounts: String) =
        parseRemaining(JSONObject("""{"accounts":[${accounts.joinToString()}],"selected":$selected}"""))
    private fun rows(selected: String, vararg accounts: String) = (parse(selected, *accounts) as Remaining.Accounts).rows

    @Test fun showsSelectedAccountsInServerOrder() {
        val rows = rows("""["c","gone","a"]""", account("a", "Claude"), account("b", "Codex"), account("c", "Ollama"))
        assertEquals(listOf("Claude", "Ollama"), rows.map { it.label })
    }

    @Test fun tellsNoReadingsFromNoSelection() {
        assertEquals(Remaining.NoReadings, parse("null"))
        assertEquals(Remaining.NoReadings, parse("""["a"]"""))
        assertEquals(Remaining.NoneSelected, parse("[]", account("a")))
        assertEquals(Remaining.NoneSelected, parse("null", account("a")))
    }

    @Test fun readsWindowsAndLowValues() {
        val row = rows("""["a"]""", account("a", session = window(10), weekly = window(10.4))).single()
        assertEquals(Reading(10.0, null), row.session)
        assertTrue(row.session!!.low)
        assertFalse(row.weekly!!.low)
        val empty = rows("""["a"]""", account("a", session = window(0))).single()
        assertTrue(empty.session!!.low)
        assertNull(empty.weekly)
        assertFalse(empty.outdated(now))
    }

    @Test fun rejectsAnswersItCannotTrust() {
        for (bad in listOf(window(101), window(-1), "3", "{}")) {
            assertThrows(bad, Exception::class.java) { parse("""["a"]""", account("a", session = bad)) }
        }
        assertThrows(IllegalArgumentException::class.java) { parse("""["a"]""", account("a", fetched = "yesterday")) }
        assertThrows(JSONException::class.java) { parseRemaining(JSONObject("{}")) }
    }

    @Test fun readsZeroToNineFractionalDigits() {
        for (digits in 0..9) {
            val fraction = if (digits == 0) "" else "." + "123456789".take(digits)
            for (zone in listOf("Z", "+00:00")) {
                val time = "2026-12-31T14:00:00$fraction$zone"
                val row = rows("""["a"]""", account("a", session = window(50, time), fetched = time)).single()
                assertEquals(time, Instant.parse("2026-12-31T14:00:00${fraction}Z"), row.session!!.resets)
                assertEquals(time, row.session.resets, row.fetched)
            }
        }
    }

    @Test fun aPassedResetMakesTheReadingOld() {
        val (row) = rows("""["a"]""", account("a", session = window(5, "2026-12-31T12:00:00Z"), weekly = window(60, "2027-01-02T00:00:00Z")))
        assertFalse(row.outdated(now.minusSeconds(1)))
        assertTrue(row.outdated(now))
        assertTrue(row.session!!.expired(now))
        assertFalse(row.weekly!!.expired(now))
        assertTrue(rows("""["a"]""", account("a", session = window(5), stale = true)).single().outdated(now))
    }

    @Test fun savedReadingsDoNotStayCurrent() {
        val shown = parse("""["a"]""", account("a", session = window(50, "2026-12-31T12:20:00Z"), weekly = window(60, "2027-01-02T00:00:00Z")))
            as Remaining.Accounts
        assertEquals(shown, aged(shown, now, now.plusSeconds(READING_LIFE - 1)))
        assertTrue(aged(shown, now, now.plusSeconds(READING_LIFE)).rows.single().stale)
        // First the reset, then the age limit, then the age itself moves on.
        assertEquals(now.plusSeconds(1200), nextChange(shown, now, now))
        assertEquals(now.plusSeconds(READING_LIFE), nextChange(shown, now, now.plusSeconds(1200)))
        assertEquals(now.plusSeconds(READING_LIFE + 900), nextChange(shown, now, now.plusSeconds(READING_LIFE)))
    }

    @Test fun mapsServerRefusals() {
        assertEquals(Remaining.NotConnected, remainingProblem(409))
        for (code in listOf(400, 404, 500, 503)) assertEquals(Remaining.Unavailable, remainingProblem(code))
    }

    @Test fun countsWholeAccountsAndKeepsRoomForTheRest() {
        fun fits(space: Float) = wholeRows(listOf(40f, 40f, 40f), space, 10f, 15f)
        assertEquals(3, fits(140f))
        assertEquals(2, fits(139f))
        assertEquals(2, fits(105f))
        assertEquals(1, fits(104f))
        assertEquals(0, fits(54f))
        // All of them can fit where one and the count do not.
        assertEquals(1, wholeRows(listOf(40f), 40f, 10f, 15f))
    }
}
