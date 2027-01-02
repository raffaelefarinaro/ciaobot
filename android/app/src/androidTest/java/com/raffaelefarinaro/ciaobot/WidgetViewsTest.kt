package com.raffaelefarinaro.ciaobot

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.util.SizeF
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.RemoteViews
import android.widget.TextView
import android.widget.ViewFlipper
import androidx.test.core.app.ActivityScenario
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.time.Instant
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Draws every widget at each size and writes PNGs to the app's external files for a visual check. */
@RunWith(AndroidJUnit4::class)
class WidgetViewsTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val now = Instant.parse("2026-12-31T12:00:00Z")

    private fun chat(id: String, title: String, minutes: Long, project: String, color: String,
                     asks: Boolean = false, unread: Boolean = false, working: Boolean = false) =
        ChatRow(id, title, "Work", now.minusSeconds(minutes * 60).toString(), asks, unread, working, project, color)

    private val chats = listOf(
        chat("a", "Approve the Q1 planning note", 4, "Planning", "amber", asks = true),
        chat("c", "Summarise this week’s inbox", 52, "Inbox", "cyan", unread = true),
        chat("b", "Weekly sales report", 1, "Reports", "amber", working = true),
        chat("d", "Daily Turkish practice - 13", 540, "Turkish", "cyan"),
        chat("e", "Draft the launch email", 3000, "Launch", "amber"),
        chat("f", "Book the Lisbon flights", 4800, "Travel", "cyan")
    )
    private val board = TaskBoard(listOf(
        TaskCard("a".repeat(32), "Approve the launch checklist", "In review", "Mobile app", null, true),
        TaskCard("b".repeat(32), "Draft the store listing for the next release", "To do", "Launch", null, false),
        TaskCard("c".repeat(32), "Verify offline pairing", "In progress", "Mobile app", Tier.WORKING, false),
        TaskCard("d".repeat(32), "Choose a venue", "In progress", "Offsite", Tier.NEEDS_YOU, false)
    ), 2, false)
    private val usage = listOf(
        UsageRow("Messages sent", 42, 35.0), UsageRow("Chats opened", 8, 6.2), UsageRow("Tasks completed", 6, 4.1),
        UsageRow("Chats archived", 3, 2.5), UsageRow("Projects worked on", 4, null)
    )
    private fun reading(remaining: Int, hours: Long? = 50) = Reading(remaining.toDouble(), hours?.let { now.plusSeconds(it * 3600) })
    private fun account(label: String, session: Reading?, weekly: Reading?, stale: Boolean = false) =
        Account(label, session, weekly, now.minusSeconds(if (stale) 3 * 3600 else 120), stale)
    private val accounts = listOf(
        account("Claude", reading(72, 3), reading(41)), account("Claude 2", reading(100, 5), reading(64, 90)),
        account("Codex", reading(88, 2), reading(35, 120)), account("Ollama", null, reading(93, 70))
    )
    /** Low, a passed reset, no reset time, out of date and more accounts than fit. */
    private val troubled = listOf(
        account("Claude", reading(8, 1), reading(41)), account("Claude 2", reading(64, -1), reading(3)),
        account("Codex", reading(0, 2), reading(100, null), stale = true), account("Ollama", null, null)
    ) + (2..6).map { account("Ollama $it", reading(50), reading(50)) }
    private val states = mapOf("off" to Remaining.NotConnected, "unselected" to Remaining.NoneSelected,
        "no-readings" to Remaining.NoReadings, "unavailable" to Remaining.Unavailable)
    private val sizes = mapOf(
        "small" to SizeF(170f, 170f), "medium" to SizeF(364f, 170f), "large" to SizeF(364f, 382f),
        "short" to SizeF(364f, 110f), "one-row" to SizeF(364f, 140f), "narrow" to SizeF(170f, 382f), "minimum" to SizeF(110f, 110f)
    )

    private fun draw(context: Context, name: String, size: SizeF, check: (ViewGroup) -> Unit = {}, view: WidgetViews.() -> RemoteViews) =
        instrumentation.runOnMainSync {
            val density = context.resources.displayMetrics.density
            val frame = FrameLayout(context)
            val root = WidgetViews(context, size, "studio", { null }, { null }).view().apply(context, frame)
            frame.addView(root)
            val width = (size.width * density).toInt()
            val height = (size.height * density).toInt()
            frame.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            frame.layout(0, 0, width, height)
            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            frame.draw(Canvas(bitmap))
            val folder = File(instrumentation.targetContext.getExternalFilesDir(null), "widgets").apply { mkdirs() }
            File(folder, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
            root.findViewById<ViewGroup>(R.id.widget_body)?.let {
                checkWhole(name, it, it.height)
                check(it)
            }
        }

    private val cut = mutableListOf<String>()

    private fun checkWhole(name: String, group: ViewGroup, limit: Int) {
        for (i in 0 until group.childCount) {
            val child = group.getChildAt(i)
            if (child.visibility != View.VISIBLE) continue
            if (child.top < 0 || child.bottom > limit) {
                val id = if (child.id == View.NO_ID) "group" else child.resources.getResourceEntryName(child.id)
                cut += "$name: $id ${(child as? TextView)?.text ?: ""} ${child.top}..${child.bottom} of $limit"
            }
            if (child is ViewGroup) checkWhole(name, child, child.height)
        }
    }

    /** Every account is either drawn or counted, and each drawn one has its own description. */
    private fun counted(name: String, total: Int): (ViewGroup) -> Unit = { body ->
        val children = (0 until body.childCount).map(body::getChildAt)
        val drawn = children.filter { !it.contentDescription.isNullOrEmpty() }
        val more = children.firstNotNullOfOrNull { it.findViewById<TextView>(R.id.widget_more) }?.text
            ?.filter(Char::isDigit)?.toString()?.toInt() ?: 0
        assertTrue("$name draws no account", drawn.isNotEmpty())
        assertEquals(name, total, drawn.size + more)
    }

    private val saved = instrumentation.targetContext.getSharedPreferences("language", Context.MODE_PRIVATE)
        .getString("choice", null) ?: "auto"

    private fun language(choice: String) = instrumentation.runOnMainSync { Language.report(instrumentation.targetContext, choice) }

    @Before fun english() = language("en")
    @After fun restore() = language(saved)

    @Test fun workingFlipsInAnAttachedRemoteViewAndStopsOnReplacement() {
        val flipped = CountDownLatch(1)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var frame: FrameLayout
            lateinit var flipper: ViewFlipper
            scenario.onActivity { activity ->
                frame = FrameLayout(activity)
                activity.setContentView(frame)
                val views = WidgetViews(activity, SizeF(364f, 220f), "studio", { null }, { null }, checking = true, motion = true)
                val root = views.chats(chats.drop(2), 0, now, true, now).apply(activity, frame)
                frame.addView(root)
                assertEquals("Checking…", root.findViewById<TextView>(R.id.widget_refresh).text)
                flipper = root.findViewById<FrameLayout>(R.id.widget_icon).getChildAt(0) as ViewFlipper
                assertEquals(8, flipper.childCount)
                assertEquals(120, flipper.flipInterval)
                flipper.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                    if (flipper.displayedChild != 0) flipped.countDown()
                }
            }
            assertTrue("No host-side frame change", flipped.await(3, TimeUnit.SECONDS))
            scenario.onActivity { activity ->
                val still = WidgetViews(activity, SizeF(364f, 220f), "studio", { null }, { null }, motion = false)
                val root = frame.getChildAt(0)
                still.chats(chats.drop(2), 0, now, true, now).reapply(activity, root)
                assertFalse(flipper.isAttachedToWindow)
                assertEquals("Working", root.findViewById<TextView>(R.id.widget_state).text)
                assertNotNull(root.findViewById<View>(R.id.widget_glyph))
                val views = WidgetViews(activity, SizeF(364f, 220f), "studio", { null }, { null }, motion = true, arrivals = setOf("c"))
                views.chats(chats.drop(2), 0, now, true, now.plusSeconds(900)).reapply(activity, root)
                assertEquals("Earlier", root.findViewById<TextView>(R.id.widget_state).text)
                assertTrue(root.findViewById<TextView>(R.id.widget_refresh).text.startsWith("Last"))
                views.chats(chats.drop(2), 0, now, false, now).reapply(activity, root)
                assertTrue(root.findViewById<TextView>(R.id.widget_refresh).text.startsWith("Retry"))
                assertEquals("Earlier", root.findViewById<TextView>(R.id.widget_state).text)
                views.chats(chats.drop(1), 1, now, true, now).reapply(activity, root)
                assertEquals("Unread", root.findViewById<TextView>(R.id.widget_state).text)
            }
        }
    }

    @Test fun twoRowLists() {
        for (night in listOf(false, true)) {
            val config = Configuration(instrumentation.targetContext.resources.configuration).apply {
                uiMode = uiMode and Configuration.UI_MODE_NIGHT_MASK.inv() or
                    if (night) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
            }
            val context = instrumentation.targetContext.createConfigurationContext(config)
            val mode = if (night) "dark" else "light"
            val size = SizeF(364f, 220f)
            draw(context, "chats-list-$mode", size, { assertEquals(2, it.childCount) }) {
                chats(listOf(chats[0], chats[2]), 1, now, true, now)
            }
            draw(context, "tasks-list-$mode", size, { assertEquals(2, it.childCount) }) {
                tasks(board, "emerald", "Work", now)
            }
            draw(context, "tasks-retry-$mode", size) { tasks(board, "emerald", "Work", now, false) }
            draw(context, "chats-retry-$mode", size) { unavailable(true) }
        }
        assertTrue(cut.joinToString("\n"), cut.isEmpty())
    }

    @Test fun everySizeShowsWholeRows() {
        for (night in listOf(false, true)) for (scale in listOf(1f, 1.3f)) {
            val config = Configuration(instrumentation.targetContext.resources.configuration).apply {
                uiMode = uiMode and Configuration.UI_MODE_NIGHT_MASK.inv() or
                    if (night) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
                fontScale = scale
            }
            val context = instrumentation.targetContext.createConfigurationContext(config)
            val mode = (if (night) "dark" else "light") + if (scale > 1) "-large-text" else ""
            for ((name, size) in sizes) {
                draw(context, "remaining-$name-$mode", size, counted(name, 4)) { remaining(Remaining.Accounts(accounts), "blue", "Work", now) }
                draw(context, "remaining-two-$name-$mode", size, counted(name, 2)) {
                    remaining(Remaining.Accounts(accounts.take(3) - accounts[1]), "blue", "Work", now)
                }
                draw(context, "remaining-low-$name-$mode", size, counted(name, 9)) { remaining(Remaining.Accounts(troubled), "blue", "Work", now) }
                for ((state, value) in states) draw(context, "remaining-$state-$name-$mode", size) { remaining(value, "blue", "Work", now) }
                draw(context, "chats-$name-$mode", size) { chats(chats, 2, now, true, now) }
                draw(context, "chats-offline-$name-$mode", size) {
                    chats(chats.takeLast(3), 0, now.minusSeconds(3600), false, now)
                }
                draw(context, "chats-empty-$name-$mode", size) { chats(emptyList(), 0, now, true, now) }
                draw(context, "tasks-$name-$mode", size) { tasks(board, "emerald", "Work") }
                draw(context, "tasks-empty-$name-$mode", size) { tasks(TaskBoard(emptyList(), 0, false), "emerald", "Work") }
                draw(context, "usage-$name-$mode", size) { usage(usage, "blue", "Work") }
                draw(context, "signed-out-$name-$mode", size) {
                    problem("Chats", "Signed out", "Sign in to studio in Ciaobot.")
                }
                draw(context, "quick-$name-$mode", size) { quickActions() }
            }
        }
        assertTrue(cut.joinToString("\n"), cut.isEmpty())
    }

    @Test fun everyLanguageFits() {
        val target = instrumentation.targetContext
        for (language in Language.supported - "en") for (scale in listOf(1f, 1.3f)) {
            language(language)
            assertEquals(language, Language.code)
            assertNotEquals("New chat", tr("New chat"))
            val context = target.createConfigurationContext(
                Configuration(target.resources.configuration).apply { fontScale = scale })
            val lanes = TaskBoard(board.cards.map {
                it.copy(lane = when (it.lane) { "In review" -> tr("In review"); "To do" -> tr("To do"); else -> tr("In progress") })
            }, 2, false)
            val stats = parseUsage(JSONObject("""{"workspace":"Work","today":{"messages_sent":1042,"avg_messages_sent_30d":35.5,
                "chats_opened":8,"tasks_completed":6,"chats_archived":3,"projects_worked_on":4}}"""), "Work")
            for ((name, size) in sizes) {
                val file = "$name-$language" + if (scale > 1) "-large-text" else ""
                draw(context, "chats-$file", size) { chats(chats, 2, now, true, now) }
                draw(context, "chats-offline-$file", size) { chats(chats.takeLast(3), 0, now.minusSeconds(7200), false, now) }
                draw(context, "tasks-$file", size) { tasks(lanes, "emerald", "Work") }
                draw(context, "remaining-$file", size, counted(file, 4)) { remaining(Remaining.Accounts(accounts), "blue", "Work", now) }
                draw(context, "remaining-low-$file", size, counted(file, 9)) { remaining(Remaining.Accounts(troubled), "blue", "Work", now) }
                for ((state, value) in states) draw(context, "remaining-$state-$file", size) { remaining(value, "blue", "Work", now) }
                draw(context, "usage-$file", size) { usage(stats, "blue", "Work") }
                draw(context, "signed-out-$file", size) {
                    problem(tr("Tasks"), tr("Sign in to see tasks"), tr("Sign in to {server} in Ciaobot.", "server" to "studio"))
                }
                draw(context, "quick-$file", size) { quickActions() }
            }
        }
        assertTrue(cut.joinToString("\n"), cut.isEmpty())
    }

    @Test fun remainingFitsTheLargestText() {
        val target = instrumentation.targetContext
        val context = target.createConfigurationContext(Configuration(target.resources.configuration).apply { fontScale = 2f })
        for (language in Language.supported) {
            language(language)
            for ((name, size) in sizes) {
                draw(context, "remaining-$name-$language-largest-text", size, counted(name, 9)) {
                    remaining(Remaining.Accounts(troubled), "blue", "Work", now)
                }
            }
        }
        assertTrue(cut.joinToString("\n"), cut.isEmpty())
    }

    @Test fun remainingReadsEachAccount() {
        val spoken = mutableListOf<String>()
        fun read(size: String, now: Instant) {
            spoken.clear()
            draw(instrumentation.targetContext, "remaining-spoken", sizes.getValue(size), { body ->
                for (i in 0 until body.childCount) body.getChildAt(i).contentDescription?.let { spoken += it.toString() }
            }) { remaining(Remaining.Accounts(troubled), "blue", "Work", now) }
        }
        read("narrow", now)
        assertEquals("Claude: Session: 8% (Low), Weekly: 41%", spoken[0])
        assertEquals("Claude 2: Session: Out of date, Weekly: 3% (Low). Out of date · 2 minutes ago", spoken[1])
        assertEquals("Codex: Session: 0% (Low), Weekly: 100%. Out of date · 3 hours ago", spoken[2])
        assertEquals("Ollama: Session: Not reported, Weekly: Not reported", spoken[3])
        read("large", now)
        assertTrue(spoken[0], spoken[0].startsWith("Claude: Session: 8% (Low), Resets "))
        // The same readings after the first reset.
        read("narrow", now.plusSeconds(3600))
        assertTrue(spoken[0], spoken[0].startsWith("Claude: Session: Out of date, Weekly: 41%. Out of date"))
    }
}
