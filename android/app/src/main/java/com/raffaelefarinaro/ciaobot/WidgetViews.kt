package com.raffaelefarinaro.ciaobot

import android.app.PendingIntent
import android.content.Context
import android.content.res.Configuration
import android.graphics.Typeface
import android.os.Build
import android.text.SpannableString
import android.text.Spanned
import android.text.TextPaint
import android.text.TextUtils
import android.text.format.DateFormat
import android.text.style.TypefaceSpan
import android.text.style.UnderlineSpan
import android.util.SizeF
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import java.math.RoundingMode
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.ceil
import kotlin.math.roundToInt

/**
 * Draws the Home Screen widgets at one size, matching the iOS widgets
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

    fun remaining(state: Remaining, color: String?, workspace: String, now: Instant): RemoteViews {
        fun path(route: String) = if (workspace.isEmpty()) "/" else scopedPath(route, workspace)
        val settings = state == Remaining.NotConnected || state == Remaining.NoneSelected
        // A name cut in the middle says less than the short one.
        val room = size.width - dp(32f) - dp(23f)
        val title = tr("Usage remaining").takeIf { textWidth(it, 13f, medium = true) <= room } ?: tr("Usage")
        val card = card(title, color, path(if (settings) "/widget/usage/settings" else "/widget/usage"))
        // Too little room would leave only an ellipsis.
        if (room - textWidth(title, 13f, medium = true) - dp(8f) < minOf(dp(40f), textWidth(server, 12f))) card.setTextViewText(R.id.widget_source, "")
        val text = when (state) {
            is Remaining.Accounts -> return card.also { accounts(it, state.rows, color, open(path("/widget/usage")), now) }
            Remaining.NotConnected -> tr("Turn on usage in Ciaobot settings")
            Remaining.NoneSelected -> tr("Choose accounts in Settings")
            Remaining.NoReadings -> tr("No readings yet")
            Remaining.Unavailable -> tr("Usage unavailable")
        }
        val width = size.width - dp(32f)
        val scale = scaleToFit(15f, wordWidth(text, 15f), width)
        var lines = (bodyHeight(footer = false) / sp(TITLE_LINE)).toInt()
        if (lines * width < textWidth(text, 15f, medium = true) * scale * 1.25f) {
            bare(card)
            lines = (bareHeight() / sp(TITLE_LINE)).toInt()
        }
        card.add(message(text, "").also {
            it.setInt(R.id.widget_row_title, "setMaxLines", lines.coerceIn(1, 4))
            it.setTextViewTextSize(R.id.widget_row_title, TypedValue.COMPLEX_UNIT_PX, pixels(15f) * scale)
        })
        return card
    }

    private fun accounts(card: RemoteViews, rows: List<Account>, color: String?, tap: PendingIntent?, now: Instant) {
        val percent = NumberFormat.getPercentInstance(Language.locale).apply { roundingMode = RoundingMode.HALF_UP }
        val resetTime = DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(Language.locale,
            if (DateFormat.is24HourFormat(context)) "MMMdHm" else "MMMdhm"), Language.locale)
        val names = listOf(tr("Session"), tr("Weekly"))
        fun current(reading: Reading?) = reading?.takeIf { !it.expired(now) }
        fun isLow(reading: Reading?) = current(reading)?.low == true
        fun value(reading: Reading?) = current(reading)?.let { percent.format(it.remaining / 100) } ?: "—"
        fun lowText(reading: Reading?) = "${tr("Low")} ${value(reading)}"
        fun reset(reading: Reading?) = when {
            reading == null -> tr("Not reported")
            reading.expired(now) -> tr("Out of date")
            reading.resets == null -> tr("Reset time unavailable")
            else -> tr("Resets {time}", "time" to resetTime.format(reading.resets.atZone(ZoneId.systemDefault())))
        }
        fun late(account: Account, age: String) = if (account.outdated(now)) "${tr("Out of date")} · $age" else ""
        fun late(account: Account) = late(account,
            (shortAge(account.fetched, now) ?: Language.ago(account.fetched, now)).replace(' ', '\u00a0'))

        val width = size.width - dp(32f)
        val readings = rows.flatMap { listOf(it.session, it.weekly) }
        fun valueWidth(words: Boolean, text: Float) =
            readings.maxOf { textWidth(if (words && isLow(it)) lowText(it) else value(it), text, medium = true) } + 2
        // Session and Weekly side by side need room for a value each.
        val cell = (width - sp(68f) - 2 * dp(12f)) / 2
        val style = when {
            size.width < 220 || cell < valueWidth(words = false, 13f) -> R.layout.widget_remaining_small
            size.height >= 260 -> R.layout.widget_remaining_large
            else -> R.layout.widget_remaining_medium
        }
        val column = (width - dp(16f)) / 2
        val nameWidth = names.maxOf { textWidth(it, 12f) } + dp(6f)
        // "Low" is written out where it fits for every account, and is an underline elsewhere.
        val words = valueWidth(words = true, if (style == R.layout.widget_remaining_large) 14f else 13f) <= when (style) {
            R.layout.widget_remaining_small -> width - nameWidth
            R.layout.widget_remaining_large -> column - nameWidth
            else -> cell - dp(44f)
        }
        val figures = valueWidth(words, 13f)
        val resetLines = ceil(readings.maxOf { textWidth(reset(it), 11f) } * 1.1f / column).toInt().coerceIn(1, 3)
        fun noteLines(account: Account) = ceil(textWidth(late(account), 11f) * 1.1f / width).toInt().coerceIn(1, 3)

        fun height(account: Account) = when (style) {
            R.layout.widget_remaining_small -> 3 * sp(16f) + if (account.outdated(now)) noteLines(account) * sp(14f) else 0f
            R.layout.widget_remaining_large -> sp(20f) + sp(18f) + dp(12f) + resetLines * sp(15f)
            else -> sp(22f) + if (account.outdated(now)) sp(14f) else 0f
        }
        val gap = dp(if (style == R.layout.widget_remaining_large) 12f else if (style == R.layout.widget_remaining_small) 6f else 3f)
        val above = dp(if (style == R.layout.widget_remaining_small) 2f else 4f)
        val more = sp(14f) + above
        val head = if (style == R.layout.widget_remaining_medium) sp(16f) else 0f
        val body = bodyHeight(footer = false)
        var terse = false
        var fits = wholeRows(rows.map(::height), body - head, gap, more)
        if (fits == 0) {
            // The accounts matter more than the widget's name.
            bare(card)
            fits = wholeRows(rows.map(::height), bareHeight() - head, gap, more)
        }
        if (fits == 0) {
            terse = true
            fits = wholeRows(rows.map { 2 * sp(16f) }, bareHeight(), gap, sp(14f))
        }
        val layout = if (terse) R.layout.widget_remaining_small else style
        if (layout == R.layout.widget_remaining_medium) card.add(RemoteViews(context.packageName, R.layout.widget_remaining_head).also {
            it.setTextViewText(R.id.widget_session_name, names[0])
            it.setTextViewText(R.id.widget_weekly_name, names[1])
            for (ids in listOf(SESSION, WEEKLY)) it.fit(ids.name, 11f, names.maxOf { name -> textWidth(name, 11f) }, cell)
        })
        for ((index, account) in rows.take(fits).withIndex()) {
            val row = RemoteViews(context.packageName, layout)
            val outdated = account.outdated(now)
            val density = context.resources.displayMetrics.density
            row.setViewPadding(R.id.widget_row, 0, if (index == 0) 0 else (gap * density).roundToInt(), 0, 0)
            row.setOnClickPendingIntent(R.id.widget_row, tap)
            val labelSize = if (layout == R.layout.widget_remaining_large) 14f else 13f
            val labelRoom = if (layout == R.layout.widget_remaining_medium) sp(68f) else width
            row.setTextViewText(R.id.widget_label, account.label)
            row.fit(R.id.widget_label, labelSize, textWidth(account.label, labelSize, medium = true), labelRoom)
            row.setTextViewText(R.id.widget_note, late(account))
            if (layout == R.layout.widget_remaining_small) row.setInt(R.id.widget_note, "setMaxLines", noteLines(account))
            else row.fit(R.id.widget_note, 11f, textWidth(late(account), 11f),
                if (layout == R.layout.widget_remaining_medium) width else width - textWidth(account.label, 14f, medium = true) - dp(9f))
            row.setViewVisibility(R.id.widget_note, if (outdated && !terse) View.VISIBLE else View.GONE)
            for ((name, reading, ids) in listOf(Triple(names[0], account.session, SESSION), Triple(names[1], account.weekly, WEEKLY))) {
                val low = isLow(reading)
                row.setTextViewText(ids.name, name)
                if (layout != R.layout.widget_remaining_medium) row.fit(ids.name, 12f, nameWidth - dp(6f),
                    (if (layout == R.layout.widget_remaining_large) column else width) - valueWidth(words, if (layout == R.layout.widget_remaining_large) 14f else 13f) - dp(6f))
                row.setTextViewText(ids.value, if (!low) value(reading) else if (words) lowText(reading) else underlined(value(reading)))
                row.recolor(ids.value, if (low) R.color.ciao_error else if (outdated) R.color.ciao_secondary_text else R.color.ciao_text)
                row.setTextViewText(ids.reset, reset(reading))
                row.setInt(ids.reset, "setMaxLines", resetLines)
                val shown = current(reading)
                row.setViewVisibility(ids.bar, if (shown == null) View.INVISIBLE else View.VISIBLE)
                row.setInt(ids.bar, "setImageLevel", ((shown?.remaining ?: 0.0) * 100).roundToInt())
                row.tint(ids.bar, if (low) ERROR else if (outdated) NEUTRAL else ACCENTS[color] ?: NEUTRAL)
                row.setViewPadding(ids.track, 0, 0, ((figures + dp(8f)) * density).roundToInt(), 0)
                row.setViewVisibility(ids.track, if (cell - figures - dp(8f) < 16) View.GONE else View.VISIBLE)
            }
            if (terse) {
                // No room for the names: TalkBack still reads them.
                val both = listOf(account.session, account.weekly)
                val line = if (outdated) tr("Out of date") else
                    TextUtils.concat(*both.flatMap { listOf(" · ", if (isLow(it)) underlined(value(it)) else value(it)) }.drop(1).toTypedArray())
                row.setTextViewText(R.id.widget_session_name, line)
                row.fit(R.id.widget_session_name, 12f, textWidth(line.toString(), 12f), width)
                row.recolor(R.id.widget_session_name, if (outdated || both.any(::isLow)) R.color.ciao_error else R.color.ciao_text)
                row.setViewVisibility(R.id.widget_session_value, View.GONE)
                row.setViewVisibility(R.id.widget_weekly, View.GONE)
            }
            row.setContentDescription(R.id.widget_row, listOf(
                "${account.label}: " + names.zip(listOf(account.session, account.weekly)).joinToString { (name, reading) ->
                    "$name: " + when {
                        reading == null -> tr("Not reported")
                        reading.expired(now) -> tr("Out of date")
                        else -> value(reading) + (if (reading.low) " (${tr("Low")})" else "") +
                            if (layout == R.layout.widget_remaining_large) ", ${reset(reading)}" else ""
                    }
                }, late(account, Language.ago(account.fetched, now))).filter(String::isNotEmpty).joinToString(". "))
            card.add(row)
        }
        if (fits < rows.size) card.add(RemoteViews(context.packageName, R.layout.widget_remaining_more).also {
            it.setViewPadding(R.id.widget_more, 0, if (terse) 0 else (above * context.resources.displayMetrics.density).roundToInt(), 0, 0)
            it.setTextViewText(R.id.widget_more, tr("+{n} more", "n" to rows.size - fits))
        })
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
        it.setViewVisibility(R.id.widget_header, View.VISIBLE)
        pad(it, top = 14f)
        it.setOnClickPendingIntent(android.R.id.background, open(path))
    }

    private fun pad(card: RemoteViews, top: Float) {
        fun pixels(value: Float) = (value * context.resources.displayMetrics.density).roundToInt()
        card.setViewPadding(android.R.id.background, pixels(16f), pixels(top), pixels(16f), pixels(6f))
    }

    /** Gives the header's room to the body, which then has [bareHeight]. */
    private fun bare(card: RemoteViews) {
        card.setViewVisibility(R.id.widget_header, View.GONE)
        pad(card, top = 6f)
    }
    private fun bareHeight() = bodyHeight(footer = false) + sp(22f) + dp(14f) - dp(6f)

    private fun pixels(text: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, text, context.resources.displayMetrics)

    /** Large text shrinks before it is cut, but never below 9dp. */
    private fun scaleToFit(text: Float, width: Float, room: Float) =
        ((room - 1) / width).coerceIn((9 * context.resources.displayMetrics.density / pixels(text)).coerceIn(0.65f, 1f), 1f)

    private fun RemoteViews.fit(id: Int, text: Float, width: Float, room: Float) =
        setTextViewTextSize(id, TypedValue.COMPLEX_UNIT_PX, pixels(text) * scaleToFit(text, width, room))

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

    private fun RemoteViews.tint(id: Int, color: String?) = tint(id, ACCENTS[color] ?: NEUTRAL)

    private fun RemoteViews.tint(id: Int, pair: Pair<Int, Int>) {
        val (dark, light) = pair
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
    private fun wordWidth(text: String, size: Float) = text.split(' ').maxOf { textWidth(it, size, medium = true) }

    private fun textWidth(text: String, size: Float, medium: Boolean = false) = TextPaint().run {
        typeface = Typeface.create(if (medium) "sans-serif-medium" else "sans-serif", Typeface.NORMAL)
        textSize = pixels(size)
        measureText(text) / context.resources.displayMetrics.density
    }

    private fun underlined(text: String) = SpannableString(text).apply {
        setSpan(UnderlineSpan(), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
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

    private class WindowIds(val name: Int, val value: Int, val track: Int, val bar: Int, val reset: Int)

    private companion object {
        val SESSION = WindowIds(R.id.widget_session_name, R.id.widget_session_value, R.id.widget_session_track, R.id.widget_session_bar, R.id.widget_session_reset)
        val WEEKLY = WindowIds(R.id.widget_weekly_name, R.id.widget_weekly_value, R.id.widget_weekly_track, R.id.widget_weekly_bar, R.id.widget_weekly_reset)
        const val ROW = 42f
        const val HEADING = 21f
        const val GAP = 8f
        const val TITLE_LINE = 18f

        /** --error-text, dark and light. */
        val ERROR = 0xffff7f75.toInt() to 0xffb3201f.toInt()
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
