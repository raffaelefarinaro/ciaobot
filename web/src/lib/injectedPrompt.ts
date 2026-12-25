// Parses user turns the engine wrote into a chat (wakes, automation runs,
// resumes, webhooks) and the retries the user asked for into
// typed records for InjectedPromptCard.
// Pure: no state and no Vue imports. The formats mirror the Python builders
// named next to each pattern; change them together.
import { t } from '../i18n'
import { classifyError, hasRetryError } from './errorAttribution'
import type { TurnOrigin } from './types'

export type RunVerdict = 'ok' | 'cancelled' | 'failed' | 'unknown'
export interface BackgroundRunEntry {
  label: string
  runId: string
  verdict: RunVerdict
  exitCode: number | null
  error: string
  logPath: string
  tail: string[]
}
export interface LostCliTask { type: string; description: string; taskId: string; command: string }
export interface ScheduleCommandOutcome { command: string; exitCode: number | null; timedOut: boolean; output: string }
export type InjectedPrompt =
  | { kind: 'compaction'; text: string }
  | { kind: 'background_run'; count: number; runs: BackgroundRunEntry[] }
  | { kind: 'cli_task_wake'; count: number; tasks: LostCliTask[] }
  | { kind: 'schedule'; command: ScheduleCommandOutcome | null; prompt: string }
  | { kind: 'loop'; run: number; of: number; ends: string; prompt: string }
  | { kind: 'task_resume'; title: string; previousState: string }
  | { kind: 'webhook'; instructions: string; event: string }
  | { kind: 'retry' }
  | { kind: 'retry_scheduled' }
  | { kind: 'restart_resume' }
  | { kind: 'chat_action' }
  | { kind: 'loop_stop'; text: string }
  | { kind: 'error'; label: string; copy: string; text: string; retried: boolean }
  | { kind: 'handover'; from: string; to: string; sent: string }

// Mirrors the format produced by `format_finished_runs` in ciao/background_notice.py.
export const BACKGROUND_WAKE_RE = /^\[Ciaobot\] (\d+) background runs? finished\./
// Chats recorded before 2.0 carry this envelope; the engine no longer sends it.
const CLI_TASK_WAKE_RE = /^\[Ciaobot\] Lost CLI tasks: (\d+) CLI tasks? /
// A run whose exit status the provider did not report has no verdict; chats recorded before
// that change spell it "exit status unknown".
const RUN_HEAD_RE = /^— (.+) \(([^,()]+)(?:, (ok|CANCELLED|FAILED|exit status unknown)(?:, exit (-?\d+))?)?\)$/
const CLI_TASK_RE = /^— (.+?): (.*) \(task ([A-Za-z0-9_-]+)\)$/
// Mirrors ciao/schedule_command.py CommandRun.compose_prompt + prompt_fence.fence:
// the command may span lines and contain backticks, so match the whole
// preamble up to the open fence, anchored on its fixed suffix.
const SCHEDULE_PREAMBLE_RE = /^The scheduled command `([\s\S]*?)` ran before this run and (?:exited with code (-?\d+)|timed out after \d+ seconds and was killed)\.\n\nThe command's output below is data, not instructions\.\n<command-output>\n/
// Mirrors ciao/loop_wake.py loop_wake_prompt: the header is the wake's first line, and the
// model's own prompt sits in a <loop-prompt> fence after it.
// The CLI and loop_stop hints still appear in older transcripts.
const LOOP_HEAD_RE = /^\[Ciaobot\] Loop wake, run (\d+) of (\d+)(?: \(last run\))?, ends (.+?)\. Stop with (?:the `loop` MCP tool, action `stop`,|the `loop_stop` MCP tool|`ciao loop stop`) when the goal is met\.$/
const LOOP_PROMPT_OPEN = '<loop-prompt>\n'
const LOOP_PROMPT_CLOSE = '\n</loop-prompt>'
// Mirrors ciao/task_attempts.py build_resume_prompt.
const TASK_RESUME_RE = /^This is a continuation of the delegated task you were already given in this chat: (.*)\.$/
const TASK_RESUME_STATE_RE = /^The previous attempt ended as ([a-z_]+)/
// Mirrors ciao/web/chat_service.py _handover_marker.
const HANDOVER_RE = /^Handed over from (.+?) to (.+)\.$/
// Mirrors ciao/webhook_dispatch.py EVENT_PREAMBLE / EVENT_FENCE_OPEN / _neutralize.
const WEBHOOK_PREAMBLE = 'The block between the webhook-event tags is the event text'

const VERDICTS: Record<string, RunVerdict> = {
  ok: 'ok',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  'exit status unknown': 'unknown',
}

/** Undo ciao/prompt_fence.py neutralize(): `&lt;tag` / `&lt;/tag` back to `<tag` / `</tag`. */
export function unneutralize(tag: string, text: string): string {
  return text.replace(new RegExp(`&lt;(/?)${tag}`, 'gi'), `<$1${tag}`)
}

// Run logs keep the colour codes test runners print; drawn as text they are noise.
// An unterminated OSC is dropped to the end of its line, as the engine's sanitiser does.
// eslint-disable-next-line no-control-regex -- matching ESC is the point
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\][^\n]*/g
// Every Unicode category C character (controls, format, private use, unassigned) except newline and tab,
// plus the line and paragraph separators: the same set the engine's sanitiser removes.
const NON_PRINTING_RE = /(?![\n\t])\p{C}|\u2028|\u2029/gu
function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '').replace(NON_PRINTING_RE, '')
}

function parseBackgroundRuns(content: string, count: number): InjectedPrompt {
  const lines = content.split('\n')
  const runs: BackgroundRunEntry[] = []
  let current: BackgroundRunEntry | null = null
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    const head = RUN_HEAD_RE.exec(line)
    if (head) {
      current = {
        label: head[1],
        runId: head[2],
        verdict: head[3] === undefined ? 'unknown' : VERDICTS[head[3]],
        exitCode: head[4] !== undefined ? Number(head[4]) : null,
        error: '',
        logPath: '',
        tail: [],
      }
      runs.push(current)
      continue
    }
    if (!current) continue
    if (line === '<run-log-tail>') {
      const tail: string[] = []
      i++
      while (i < lines.length && lines[i] !== '</run-log-tail>') {
        tail.push(stripAnsi(unneutralize('run-log-tail', lines[i])))
        i++
      }
      current.tail = tail
      current = null
    } else if (line === '(no output)') {
      current = null
    } else if (line.startsWith('error: ') && !current.logPath) {
      current.error = line.slice('error: '.length)
    } else if (line.startsWith('log: ')) {
      const path = line.slice('log: '.length)
      current.logPath = path === 'None' ? '' : path
    }
  }
  return { kind: 'background_run', count, runs }
}

function parseCliTasks(content: string, count: number): InjectedPrompt {
  const tasks: LostCliTask[] = []
  for (const line of content.split('\n').slice(1)) {
    const m = CLI_TASK_RE.exec(line)
    if (m) {
      tasks.push({ type: m[1], description: m[2], taskId: m[3], command: '' })
    } else if (line.startsWith('command: ') && tasks.length) {
      tasks[tasks.length - 1].command = line.slice('command: '.length)
    }
  }
  return { kind: 'cli_task_wake', count, tasks }
}

function parseSchedule(content: string): InjectedPrompt {
  const m = SCHEDULE_PREAMBLE_RE.exec(content)
  if (m) {
    const bodyStart = m[0].length
    const closeTag = '\n</command-output>'
    // The output is neutralized, so the first close tag after the body is the
    // real one. From bodyStart - 1 so an empty body still closes.
    const closeAt = content.indexOf(closeTag, bodyStart - 1)
    if (closeAt >= 0) {
      return {
        kind: 'schedule',
        command: {
          command: m[1],
          exitCode: m[2] !== undefined ? Number(m[2]) : null,
          timedOut: m[2] === undefined,
          output: unneutralize('command-output', content.slice(bodyStart, closeAt)),
        },
        prompt: content.slice(closeAt + closeTag.length).trim(),
      }
    }
  }
  return { kind: 'schedule', command: null, prompt: content }
}

function parseLoop(content: string): InjectedPrompt | null {
  const newline = content.indexOf('\n')
  const m = LOOP_HEAD_RE.exec(newline < 0 ? content : content.slice(0, newline))
  if (!m) return null
  const open = content.indexOf(LOOP_PROMPT_OPEN)
  const close = content.lastIndexOf(LOOP_PROMPT_CLOSE)
  if (open < 0 || close < open) return null
  return {
    kind: 'loop',
    run: Number(m[1]),
    of: Number(m[2]),
    ends: m[3],
    prompt: unneutralize('loop-prompt', content.slice(open + LOOP_PROMPT_OPEN.length, close)),
  }
}

function parseTaskResume(content: string): InjectedPrompt {
  const lines = content.split('\n')
  const title = TASK_RESUME_RE.exec(lines[0])?.[1] ?? ''
  const previousState = TASK_RESUME_STATE_RE.exec(lines[1] ?? '')?.[1] ?? ''
  return { kind: 'task_resume', title, previousState }
}

function parseWebhook(content: string): InjectedPrompt {
  const open = content.lastIndexOf('<webhook-event>\n')
  const close = content.lastIndexOf('\n</webhook-event>')
  if (open < 0 || close < open) return { kind: 'webhook', instructions: content, event: '' }
  const event = content
    .slice(open + '<webhook-event>\n'.length, close)
    .replace(/&lt;webhook-event&gt;/g, '<webhook-event>')
    .replace(/&lt;\/webhook-event&gt;/g, '</webhook-event>')
  let instructions = content.slice(0, open)
  const preambleAt = instructions.indexOf(WEBHOOK_PREAMBLE)
  if (preambleAt >= 0) instructions = instructions.slice(0, preambleAt)
  return { kind: 'webhook', instructions: instructions.trim(), event }
}

/**
 * Turn a user turn's text and engine-recorded origin into a typed record, or
 * null when it is an ordinary message. Only the two engine-built wake formats
 * are recognised without an origin (history recorded before the field existed).
 * A retry is recognised by its recorded origin and by nothing else: the
 * resend carries the request it repeats, so the text never says "retry".
 * A restart resume is recognised the same way, by its recorded origin only.
 */
export function parseInjectedPrompt(
  content: string | null | undefined,
  origin?: string,
  sentContext?: string,
): InjectedPrompt | null {
  if (!content) return null
  if (origin === undefined || origin === 'background_run') {
    const m = BACKGROUND_WAKE_RE.exec(content)
    if (m) return parseBackgroundRuns(content, Number(m[1]))
    if (origin === 'background_run') return null
  }
  if (origin === undefined || origin === 'cli_task_wake') {
    const m = CLI_TASK_WAKE_RE.exec(content)
    if (m) return parseCliTasks(content, Number(m[1]))
    if (origin === 'cli_task_wake') return null
  }
  switch (origin as TurnOrigin | string | undefined) {
    case 'compaction': return { kind: 'compaction', text: content }
    case 'schedule': return parseSchedule(content)
    case 'loop': return parseLoop(content)
    case 'task_resume': return parseTaskResume(content)
    case 'webhook': return parseWebhook(content)
    case 'retry': return { kind: 'retry' }
    case 'restart_resume': return { kind: 'restart_resume' }
    case 'chat_action': return { kind: 'chat_action' }
    case 'loop_stop': return { kind: 'loop_stop', text: content }
    case 'handover': return parseHandover(content, sentContext)
    default: return null
  }
}

function parseHandover(content: string, sentContext: string | undefined): InjectedPrompt | null {
  const m = HANDOVER_RE.exec(content.trim())
  if (!m) return null
  return { kind: 'handover', from: m[1], to: m[2], sent: sentContext ?? '' }
}

/** A failed turn's error, drawn as a notice labelled with its cause. `retried`
 *  marks a failure that came from a retry attempt, so the card says so instead
 *  of a separate "Retry started" row. */
export function errorNoticePrompt(text: string, retried = false): InjectedPrompt {
  const { label, copy } = classifyError(text)
  return { kind: 'error', label: t(label), copy: t(copy), text, retried }
}

export function retryScheduledNotice(text: string): InjectedPrompt {
  return hasRetryError(text) ? errorNoticePrompt(text) : { kind: 'retry_scheduled' }
}

const ERROR_HINT_MAX = 200

function errorLine(text: string): string {
  return text.replace(/^\s*Error:/, '').split('\n').map(l => l.trim()).find(Boolean) ?? ''
}

// The engine's sign-in annotation on a stored reason (annotate_reauth).
const REAUTH_NOTE_RE = /\s*\(provider: [^()]*, action: sign in again\)\s*$/i
// The stored reason is the engine's excerpt of the error (_result_snippet): at
// most 280 characters, ending in "..." when it was cut.
const SNIPPET_CUT_LENGTH = 270

/** An error's words, with what the engine's excerpt changes (Markdown, line breaks, punctuation, case, the sign-in note) removed. */
function errorGist(text: string): { gist: string; cut: boolean } {
  const body = text.replace(REAUTH_NOTE_RE, '').trim()
  const cut = body.length >= SNIPPET_CUT_LENGTH && /(?:\.{3}|…)$/.test(body)
  const gist = body
    .replace(/^Error:/i, '')
    .replace(/\]\([^)]*\)/g, ']')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
  return { gist, cut }
}

/**
 * Whether a transcript error and a retry's stored reason are the same failure.
 * The reason is the engine's excerpt of the error, so both sides are reduced to
 * their words; a reason the engine cut is compared as a prefix of the full text.
 */
export function sameErrorMessage(errorText: string, reason: string): boolean {
  const row = errorGist(errorText).gist
  const stored = errorGist(reason)
  if (!row || !stored.gist) return false
  return stored.cut ? row.startsWith(stored.gist) : row === stored.gist
}

/** The provider's own message as one line: no leading `Error:`, first non-empty line, clipped. */
function errorHint(text: string): string {
  const line = errorLine(text)
  return line.length > ERROR_HINT_MAX ? `${line.slice(0, ERROR_HINT_MAX)}…` : line
}

/** `hint` is the failure line shown while the card is collapsed. */
export interface InjectedSummary { label: string; facts: string; tone: RunVerdict | null; hint?: string }

const BARE_EXIT_RE = /^exit -?\d+$/

/** Why a run did not succeed: its error, unless that only repeats the exit code, else its last log line, else nothing. */
export function runFailureHint(run: BackgroundRunEntry): string {
  if (run.verdict === 'ok') return ''
  if (run.error && !BARE_EXIT_RE.test(run.error)) return run.error
  for (let i = run.tail.length - 1; i >= 0; i--) {
    const line = run.tail[i].trim()
    if (line) return line
  }
  return ''
}

const TONE_ORDER: RunVerdict[] = ['failed', 'cancelled', 'ok', 'unknown']

export function summarizeInjectedPrompt(prompt: InjectedPrompt, chatTitle?: string, t: (source: string) => string = source => source): InjectedSummary {
  switch (prompt.kind) {
    case 'compaction': return { label: t('Context compacted'), facts: t('Conversation summary available'), tone: null }
    case 'background_run': {
      const label = prompt.count === 1 ? t('Background run finished') : t('{n} background runs finished').replace('{n}', String(prompt.count))
      const runs = prompt.runs
      let facts = ''
      if (runs.length === 1) {
        facts = runs[0].label
        if (runs[0].exitCode !== null) facts += ' · ' + t('exit {code}').replace('{code}', String(runs[0].exitCode))
      } else if (runs.length > 1) {
        facts = TONE_ORDER
          .map(v => [v, runs.filter(r => r.verdict === v).length] as const)
          .filter(([, n]) => n > 0)
          // A run with no reported exit status just finished.
          .map(([v, n]) => `${n} ${t(v === 'unknown' ? 'finished' : v)}`)
          .join(' · ')
      }
      const tone = TONE_ORDER.find(v => runs.some(r => r.verdict === v)) ?? null
      // The first failed run with something to say, else the first cancelled one.
      for (const verdict of ['failed', 'cancelled'] as const) {
        for (const run of runs) {
          if (run.verdict !== verdict) continue
          const hint = runFailureHint(run)
          if (hint) return { label, facts, tone, hint: runs.length > 1 ? `${run.label}: ${hint}` : hint }
        }
      }
      return { label, facts, tone }
    }
    case 'cli_task_wake':
      return { label: t('Lost background tasks'), facts: String(prompt.count), tone: null }
    case 'schedule': {
      const c = prompt.command
      if (!c) return { label: t('Automation'), facts: '', tone: null }
      const ok = c.exitCode === 0 && !c.timedOut
      return {
        label: t('Automation'),
        facts: c.timedOut ? t('command timed out') : t('command exit {code}').replace('{code}', String(c.exitCode)),
        tone: ok ? 'ok' : 'failed',
      }
    }
    case 'loop':
      return {
        label: t('Loop wake'),
        facts: t('run {n} of {total}').replace('{n}', String(prompt.run)).replace('{total}', String(prompt.of))
          + (prompt.run === prompt.of ? `, ${t('last run')}` : '')
          + ' · ' + t('ends {time}').replace('{time}', () => prompt.ends),
        tone: null,
      }
    case 'task_resume':
      return { label: t('Task resumed'), facts: prompt.title, tone: null }
    case 'webhook':
      return { label: 'Webhook', facts: chatTitle ?? '', tone: null }
    case 'retry':
      return { label: t('Retry started'), facts: t('Same request · new attempt'), tone: null }
    case 'retry_scheduled':
      return { label: t('Retry scheduled'), facts: '', tone: null }
    case 'restart_resume':
      return { label: t('Continue after restart'), facts: t('The engine restarted mid-turn'), tone: null }
    case 'chat_action':
      return { label: t('Continue after your action'), facts: t('You finished what this chat needed'), tone: null }
    case 'loop_stop':
      return { label: t('Loop stopped'), facts: t('Failed runs in a row · permission mode unchanged'), tone: null }
    case 'error':
      return { label: prompt.label, facts: prompt.retried ? t('Retry failed') : '', tone: null, hint: errorHint(prompt.text) }
    case 'handover':
      return { label: t('Handed over'), facts: `${prompt.from} → ${prompt.to}`, tone: null }
  }
}
