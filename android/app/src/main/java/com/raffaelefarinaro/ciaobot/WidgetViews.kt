package com.raffaelefarinaro.ciaobot

import android.app.PendingIntent
import android.content.Context
import android.content.res.Configuration
import android.graphics.Typeface
import android.os.Build
import android.text.SpannableString
import android.text.Spanned
import android.text.TextPaint
import android.text.format.DateFormat
import android.text.style.TypefaceSpan
import android.util.SizeF
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.roundToInt

/**
 * Draws the four Home Screen widgets at one size, matching the iOS widgets
 * (`ios/Widgets`, `mac/Sources/CiaobotWidgetData`). Row and header heights are
 * fixed in sp by the layouts, so whole rows can be counted before drawing.
 */
internal class WidgetViews(
    private val context: Context, private val size: SizeF, private val server: String,
    private val open: (String) -> PendingIntent?, private val quick: (String) -> PendingIntent?
) {
    private val small = size.width < 220 || bodyHeight(footer = true) < sp(ROW)
    private val large = !small && size.height >= 260

    // Views round every length to whole pixels, so the sums here do too.
    private fun length(value: Float, unit: Int) = context.resources.displayMetrics.let {
        TypedValue.applyDimension(unit, value, it).roundToInt() / it.density
    }
    private fun sp(value: Float) = length(value, TypedValue.COMPLEX_UNIT_SP)
    private fun dp(value: Float) = length(value, TypedValue.COMPLEX_UNIT_DIP)

    private val heading = sp(HEADING)

    /** What `widget_card.xml` leaves between its header and its footer. */
    private fun bodyHeight(footer: Boolean) =
        size.height - dp(14f) - dp(6f) - dp(8f) - sp(22f) - if (footer) dp(1f) + sp(34f) else 0f

    fun chats(rows: List<ChatRow>, attention: Int, updated: Instant, live: Boolean, now: Instant): RemoteViews {
        val age = if (now.epochSecond - updated.epochSecond < 60) tr("Updated just now")
            else tr("Updated {age}", "age" to Language.ago(updated, now))
        val card = card(tr("Chats"), rows.firstOrNull()?.color, rows.firstOrNull()?.let { "/chat/${it.id}" } ?: "/")
        if (!small) footer(card, if (live) attentionText(attention) else age, tr("New chat"), quick("chat"))
        if (rows.isEmpty()) return card.also { it.add(message(tr("No open chats"), if (small && !live) age else "")) }
        if (small) {
            val top = rows.first()
            val more = rows.drop(1).count { it.tier != Tier.EARLIER }
            card.add(focus(top.title, top.tier.takeIf { it != Tier.EARLIER }?.heading, icon(top.tier), top.tier.glyphName,
                top.project.ifEmpty { top.workspace }, top.color,
                if (more > 0) tr("+{n} more", "n" to more) else if (!live) age else ""))
            return card
        }
        val fits = fitting(rows, bodyHeight(footer = true), sp(ROW), if (large) heading + dp(1f) else 0f,
            if (large) dp(GAP) else 0f) { if (large) it.tier else 0 }
        val shortDate = DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(Language.locale, "MMMd"), Language.locale)
        var previous: Tier? = null
        for (chat in rows.take(fits)) {
            if (large && chat.tier != previous) card.add(heading(chat.tier.heading, rule = true, first = previous == null))
            previous = chat.tier
            val row = row(chat.title, strong = chat.tier != Tier.EARLIER, chat.project.ifEmpty { chat.workspace },
                chat.color, if (large || chat.tier == Tier.EARLIER) "" else chat.tier.phrase, open("/chat/${chat.id}"))
            glyph(row, R.id.widget_glyph, icon(chat.tier), chat.color, chat.tier.glyphName, View.INVISIBLE)
            row.setViewVisibility(R.id.widget_state, View.GONE)
            row.setTextViewText(R.id.widget_time, parseTime(chat.activity)?.let {
                shortAge(it, now) ?: shortDate.format(it.atZone(ZoneId.systemDefault()))
            }.orEmpty())
            card.add(row)
        }
        return card
    }

    fun tasks(board: TaskBoard, color: String?, workspace: String): RemoteViews {
        fun path(id: String) = scopedPath("/widget/tasks/$id", workspace)
        val card = card(tr("Tasks"), color, path(board.cards.firstOrNull()?.id ?: "new"))
        val progress = tr("{n} in progress", "n" to board.working)
        if (!small) footer(card, progress, tr("New task"), open(path("new")), open(scopedPath("/widget/tasks", workspace)))
        if (board.cards.isEmpty()) {
            card.add(message(if (board.unreadable) tr("Check task board") else tr("No open tasks"), if (small) progress else ""))
            return card
        }
        if (small) {
            val top = board.cards.first()
            card.add(focus(top.title, medium(top.lane), icon(top), markName(top), top.project, color, progress))
            return card
        }
        // Without room for a heading above a whole row, the row names its lane instead.
        val headed = bodyHeight(footer = true) >= heading + sp(ROW)
        val fits = fitting(board.cards, bodyHeight(footer = true), sp(ROW), if (headed) heading else 0f,
            if (headed) dp(GAP) else 0f) { if (headed) it.lane else "" }
        var previous: String? = null
        for (task in board.cards.take(fits)) {
            if (headed && task.lane != previous) card.add(heading(task.lane, rule = false, first = previous == null))
            previous = task.lane
            val row = row(task.title, strong = true, task.project, color, if (headed) "" else task.lane, open(path(task.id)))
            row.setViewVisibility(R.id.widget_glyph, View.GONE)
            row.setViewVisibility(R.id.widget_time, View.GONE)
            glyph(row, R.id.widget_state, icon(task), color, markName(task), View.GONE)
            card.add(row)
        }
        return card
    }

    fun usage(rows: List<UsageRow>, color: String?, workspace: String, chosen: Boolean = false): RemoteViews {
        // The Usage page shows the app's own workspace, so a chosen one opens Home, as on iOS.
        val card = card(tr("Usage"), color, if (chosen) "/" else "/stats")
        val body = bodyHeight(footer = false)
        val tall = large && body >= sp(22f) + 5 * (sp(21f) + 16)
        val padding = if (tall) 8f else 3f
        val fits = ((body - sp(22f)) / (sp(21f) + 2 * padding)).toInt()
        val count = if (small) minOf(2, fits) else if (tall) 5 else minOf(3, fits)
        val head = usageRow(displayText(workspace), tr("Today"), tr("30-day avg."), 11f, 11f, 3f)
        head.recolor(R.id.widget_label, R.color.ciao_secondary_text)
        head.recolor(R.id.widget_today, R.color.ciao_secondary_text)
        card.add(head)
        val number = NumberFormat.getInstance(Language.locale).apply { maximumFractionDigits = 1 }
        // The narrow size wraps a long label where two lines fit.
        val tallEnough = small && body >= sp(22f) + count * (sp(34f) + 2 * padding)
        for (row in rows.take(count.coerceAtLeast(1))) {
            card.add(usageRow(row.label, number.format(row.today), row.average?.let(number::format) ?: "—",
                if (tall) 15f else 13f, if (tall) 18f else 16f, padding).also {
                val room = size.width - dp(16f) * 2 - dp(8f) - wordWidth(number.format(row.today), 16f)
                it.setInt(R.id.widget_label, "setMaxLines", if (tallEnough && wordWidth(row.label, 13f) <= room) 2 else 1)
            })
        }
        card.setInt(R.id.widget_body, "setGravity", android.view.Gravity.CENTER_VERTICAL)
        return card
    }

    fun problem(title: String, headline: String, detail: String): RemoteViews =
        card(title, null, "/").also { it.add(message(headline, detail)) }

    fun quickActions(): RemoteViews {
        val views = RemoteViews(context.packageName, R.layout.widget_quick_actions)
        views.setTextViewText(R.id.widget_source, server.ifEmpty { tr("Add a server") })
        views.setOnClickPendingIntent(android.R.id.background, open("/"))
        for ((id, action) in listOf(R.id.widget_chat to "chat", R.id.widget_voice to "voice", R.id.widget_dictate to "dictate")) {
            views.setOnClickPendingIntent(id, quick(action))
        }
        // The layout's own text follows the phone, not the choice in Ciaobot.
        val rowHeight = (size.height - dp(24f) - sp(22f)) / 3
        for ((id, label) in listOf(R.id.widget_chat_label to tr("New chat"), R.id.widget_voice_label to tr("Voice"),
            R.id.widget_dictate_label to tr("Dictate"))) {
            val wraps = rowHeight >= sp(32f) && wordWidth(label, 16f) <= size.width - dp(70f)
            views.setInt(id, "setMaxLines", if (wraps) 2 else 1)
            views.setTextViewText(id, label)
        }
        return views
    }

    private fun card(title: String, color: String?, path: String) = RemoteViews(context.packageName, R.layout.widget_card).also {
        it.setTextViewText(R.id.widget_title, title)
        it.setTextViewText(R.id.widget_source, server)
        it.tint(R.id.widget_mark, color)
        // The launcher reapplies onto the previous tree when the layout is unchanged.
        it.removeAllViews(R.id.widget_body)
        it.setInt(R.id.widget_body, "setGravity", android.view.Gravity.TOP)
        it.setViewVisibility(R.id.widget_footer, View.GONE)
        it.setOnClickPendingIntent(android.R.id.background, open(path))
    }

    private fun RemoteViews.add(child: RemoteViews) = addView(R.id.widget_body, child)

    private fun footer(card: RemoteViews, status: String, action: String, tap: PendingIntent?, statusTap: PendingIntent? = null) {
        card.setViewVisibility(R.id.widget_footer, View.VISIBLE)
        card.setTextViewText(R.id.widget_status, status)
        card.setTextViewText(R.id.widget_action, action)
        card.setOnClickPendingIntent(R.id.widget_action, tap)
        if (statusTap != null) card.setOnClickPendingIntent(R.id.widget_status, statusTap)
    }

    private fun heading(text: String, rule: Boolean, first: Boolean) =
        RemoteViews(context.packageName, R.layout.widget_heading).also {
            it.setTextViewText(R.id.widget_heading, if (rule) text else medium(text))
            it.setViewVisibility(R.id.widget_rule, if (rule) View.VISIBLE else View.GONE)
            it.setViewVisibility(R.id.widget_gap, if (first) View.GONE else View.VISIBLE)
        }

    private fun row(title: String, strong: Boolean, project: String, color: String?, phrase: String, tap: PendingIntent?) =
        RemoteViews(context.packageName, R.layout.widget_row).also {
            it.setTextViewText(R.id.widget_row_title, if (strong) medium(title) else title)
            it.setTextViewText(R.id.widget_project, listOf(project, phrase).filter(String::isNotEmpty).joinToString(" · "))
            it.setViewVisibility(R.id.widget_dot, if (project.isEmpty()) View.GONE else View.VISIBLE)
            it.tint(R.id.widget_dot, color)
            it.setOnClickPendingIntent(R.id.widget_row, tap)
        }

    private fun focus(
        title: String, heading: CharSequence?, icon: Int?, iconName: String?, project: String, color: String?, note: String
    ) = RemoteViews(context.packageName, R.layout.widget_focus).also {
        // A one-cell-high widget keeps the title and drops the note, then the project.
        var room = bodyHeight(footer = false) - dp(3f) - if (heading == null) 0f else sp(18f)
        val showProject = project.isNotEmpty() && room >= sp(TITLE_LINE) + sp(18f) + dp(2f)
        if (showProject) room -= sp(18f) + dp(2f)
        val showNote = note.isNotEmpty() && room >= sp(TITLE_LINE) + sp(16f)
        if (showNote) room -= sp(16f)
        it.setViewVisibility(R.id.widget_focus_state, if (heading == null) View.GONE else View.VISIBLE)
        it.setTextViewText(R.id.widget_heading, heading ?: "")
        glyph(it, R.id.widget_glyph, icon, color, iconName, View.GONE)
        it.setTextViewText(R.id.widget_row_title, title)
        it.setInt(R.id.widget_row_title, "setMaxLines", (room / sp(TITLE_LINE)).toInt().coerceIn(1, 3))
        it.setTextViewText(R.id.widget_project, project)
        it.tint(R.id.widget_dot, color)
        it.setViewVisibility(R.id.widget_project_line, if (showProject) View.VISIBLE else View.GONE)
        it.setTextViewText(R.id.widget_note, note)
        it.setViewVisibility(R.id.widget_note, if (showNote) View.VISIBLE else View.GONE)
    }

    private fun message(title: String, detail: String) = RemoteViews(context.packageName, R.layout.widget_message).also {
        it.setTextViewText(R.id.widget_row_title, title)
        val room = bodyHeight(footer = !small) - 2 * sp(TITLE_LINE) - dp(4f)
        val lines = (room / sp(15f)).toInt().coerceAtMost(3)
        it.setTextViewText(R.id.widget_note, detail)
        if (lines > 0) it.setInt(R.id.widget_note, "setMaxLines", lines)
        it.setViewVisibility(R.id.widget_note, if (detail.isEmpty() || lines < 1) View.GONE else View.VISIBLE)
    }

    private fun usageRow(label: String, today: String, average: String, text: Float, figure: Float, padding: Float) =
        RemoteViews(context.packageName, R.layout.widget_usage_row).also {
            it.setTextViewText(R.id.widget_label, label)
            it.setTextViewText(R.id.widget_today, today)
            it.setTextViewText(R.id.widget_average, average)
            it.setViewVisibility(R.id.widget_average, if (small) View.GONE else View.VISIBLE)
            it.setTextViewTextSize(R.id.widget_label, TypedValue.COMPLEX_UNIT_SP, text)
            it.setTextViewTextSize(R.id.widget_today, TypedValue.COMPLEX_UNIT_SP, figure)
            it.setTextViewTextSize(R.id.widget_average, TypedValue.COMPLEX_UNIT_SP, minOf(text, figure))
            val pixels = (padding * context.resources.displayMetrics.density).toInt()
            it.setViewPadding(R.id.widget_row, 0, pixels, 0, pixels)
        }

    private fun glyph(views: RemoteViews, id: Int, icon: Int?, color: String?, name: String?, empty: Int) {
        views.setViewVisibility(id, if (icon == null) empty else View.VISIBLE)
        if (icon == null) return
        views.setImageViewResource(id, icon)
        views.setContentDescription(id, name)
        views.tint(id, color)
    }

    private fun RemoteViews.tint(id: Int, color: String?) {
        val (dark, light) = ACCENTS[color] ?: NEUTRAL
        if (Build.VERSION.SDK_INT >= 31) setColorInt(id, "setColorFilter", light, dark)
        else setInt(id, "setColorFilter", if (night()) dark else light)
    }

    private fun RemoteViews.recolor(id: Int, resource: Int) {
        if (Build.VERSION.SDK_INT >= 31) setColor(id, "setTextColor", resource)
        else setTextColor(id, context.getColor(resource))
    }

    private fun night() =
        context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

    /** The longest word, which a second line would otherwise split. */
    private fun wordWidth(text: String, size: Float) = TextPaint().run {
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, size, context.resources.displayMetrics)
        text.split(' ').maxOf(::measureText) / context.resources.displayMetrics.density
    }

    private fun medium(text: String) = SpannableString(text).apply {
        setSpan(TypefaceSpan("sans-serif-medium"), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }

    private fun icon(tier: Tier) = when (tier) {
        Tier.NEEDS_YOU -> R.drawable.widget_needs_you
        Tier.UNREAD -> R.drawable.widget_unread
        Tier.WORKING -> R.drawable.widget_working
        Tier.EARLIER -> null
    }

    private fun icon(task: TaskCard) = if (task.review) R.drawable.widget_dot else task.mark?.let(::icon)
    private fun markName(task: TaskCard) = if (task.review) tr("ready to review") else task.mark?.glyphName

    private companion object {
        const val ROW = 42f
        const val HEADING = 21f
        const val GAP = 8f
        const val TITLE_LINE = 18f

        // The dark/light --accent pairs from web/src/styles/app.css.
        val NEUTRAL = 0xffb4b4c4.toInt() to 0xff5f607d.toInt()
        val ACCENTS = mapOf(
            "amber" to (0xfffb923c to 0xffc2410c), "pink" to (0xffff4d6d to 0xffd81b60),
            "cyan" to (0xff38bdf8 to 0xff0369a1), "emerald" to (0xff34d399 to 0xff047857),
            "violet" to (0xffa78bfa to 0xff7c3aed), "blue" to (0xff60a5fa to 0xff1d4ed8),
            "teal" to (0xff2dd4bf to 0xff0f766e), "lime" to (0xffa3e635 to 0xff4d7c0f),
            "fuchsia" to (0xffe879f9 to 0xffa21caf)
        ).mapValues { (_, pair) -> pair.first.toInt() to pair.second.toInt() }
    }
}
