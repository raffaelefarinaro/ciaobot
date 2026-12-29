import { formatLocale, t } from '../i18n'
import type { ChatMessage } from './types'
import { formatConnectorLabel } from './mcpLabels'
import { isDeliverablePath, isPlausibleFilePath } from './filePaths'
import { managedArtifactId, type Artifact } from './artifacts'

export type TraceOutput = { file_path: string; action?: string; artifactId?: string; title?: string }

export function artifactOutput(item: Artifact, action = 'created'): TraceOutput {
  // The artifact library returns `folder` relative to the workspace root
  // (e.g. `personal/memory-vault/Artifacts/active/<id>`), while chat file
  // links resolve against the agent root and then the vault root. A prefixed
  // library path missed both roots and fuzzy matching could land on another
  // artifact's index.html. Build the canonical vault-relative path from the id.
  const area = item.archived ? 'archived' : 'active'
  return {
    file_path: `Artifacts/${area}/${item.id}/index.html`,
    artifactId: item.id,
    title: item.title,
    action,
  }
}

/** Canonical spelling used to compare two file-card paths.
 *
 * The backend canonicalises a file touch per *tool call*
 * (`chat_broker.normalize_file_touch_paths`), never across a turn, and its
 * canonical form falls back to the raw string whenever the resolved path
 * escapes the workspace root. So one file touched by several calls in one
 * turn can reach the client under several spellings — an absolute Write
 * followed by a workspace-relative Edit, a `./` prefixed shell target, a
 * doubled separator. Keying the Outputs dedup on the raw string let every
 * spelling through, and since the row shows only the basename they rendered
 * as identical duplicate entries (the reported bug).
 */
export function normalizeOutputPath(filePath: string): string {
  let path = (filePath || '').trim().replace(/\\/g, '/')
  path = path.replace(/\/{2,}/g, '/')
  while (path.startsWith('./')) path = path.slice(2)
  while (path.includes('/./')) path = path.replace(/\/\.\//g, '/')
  return path.replace(/\/+$/, '')
}

/** True when two normalised paths name the same file.
 *
 * Beyond an exact match this accepts exactly one pair: an absolute path and
 * the workspace-relative path it ends with, including a directory. That is
 * the divergence the backend can produce for a single file. Two relative
 * paths are never folded together — `src/a.md` and `docs/src/a.md` are
 * genuinely different files.
 */
function isSameOutputFile(a: string, b: string): boolean {
  if (a === b) return true
  if (a.startsWith('/') === b.startsWith('/')) return false
  const [abs, rel] = a.startsWith('/') ? [a, b] : [b, a]
  return rel.includes('/') && abs.endsWith('/' + rel)
}

/** How much a touch says about what the turn *produced*. The Outputs list
 *  answers "what came out of this turn", so when one file was created and
 *  then edited again the creation is the truthful summary. A rank also keeps
 *  the label stable: the same turn replays in a different order from the live
 *  stream and from reloaded history, so "last touch wins" would flip the
 *  label between the two. */
const OUTPUT_ACTION_RANK: Record<string, number> = {
  created: 3,
  generated: 3,
  written: 2,
  edited: 2,
  touched: 1,
}

function outputActionRank(action?: string): number {
  if (!action) return 0
  return OUTPUT_ACTION_RANK[action.trim().toLowerCase()] ?? 1
}

/** Short tag rendered next to an output row. Maps the action values the
 *  backend actually emits (`chat_broker._FILE_TOUCH_ACTIONS` plus the
 *  `created` upgrade in `refine_file_touch_actions`); an unknown value falls
 *  through unchanged rather than being invented away. */
const OUTPUT_ACTION_TAGS: Record<string, string> = {
  created: 'new',
  generated: 'new',
  written: 'edited',
  edited: 'edited',
  surfaced: 'shown',
}

export function outputActionTag(action?: string): string {
  const key = (action || '').trim().toLowerCase()
  if (!key) return 'touched'
  return OUTPUT_ACTION_TAGS[key] || key
}

function inCheckout(path: string, roots: string[]): boolean {
  if (path.startsWith('/')) return roots.some(root => path.startsWith(`${root}/`))
  // A checkout inside the workspace may arrive as repos/app/... while the
  // project records /Users/me/workspace/repos/app.
  for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
    const prefix = '/' + path.slice(0, slash)
    if (roots.some(root => root.endsWith(prefix))) return true
  }
  return false
}

export function collectTraceOutputs(
  steps: Pick<ChatMessage, 'tool_name' | 'file_path' | 'content' | 'action' | 'tool'>[] | undefined,
  repoRoots: string[] = [],
  links: string[] = [],
  artifacts?: ReadonlyMap<string, Artifact>,
): TraceOutput[] {
  const outputs: TraceOutput[] = []
  const roots = repoRoots.map(normalizeOutputPath).filter(Boolean)
  for (const step of steps || []) {
    if (step.tool_name !== '_filecard') continue
    const filePath = step.file_path || step.content
    if (!filePath || !isPlausibleFilePath(filePath) || isScratchPath(filePath)) continue
    const key = normalizeOutputPath(filePath)
    const id = managedArtifactId(key)
    if (id && step.tool === 'artifact') {
      const item = artifacts?.get(id)
      outputs.push(item ? artifactOutput(item, step.action)
        : { file_path: key, artifactId: id, title: step.content, action: step.action })
      continue
    }
    // Explicit handoffs can be any workspace file. Artifact ownership still
    // comes from the index, and an ordinary preview isn't a handoff.
    if (step.action === 'surfaced') {
      const item = id && artifacts?.get(id)
      if (item) outputs.push(artifactOutput(item, 'surfaced'))
      else if (!id && (step.tool === 'file_surface' || step.tool === 'mcp__ciaobot__file_surface')) {
        outputs.push({ file_path: filePath, action: 'surfaced' })
      }
      continue
    }
    // A missing checkout path must never turn every tool write into an output.
    if (isRepoOutput(key, roots)) continue
    if (!isDeliverablePath(key) && !isImageFilePath(key) && step.action !== 'generated') continue
    const item = id && artifacts?.get(id)
    if (item) {
      outputs.push(artifactOutput(item, step.action))
      continue
    }
    outputs.push({
      file_path: filePath,
      ...(step.action ? { action: step.action } : {}),
    })
  }
  // Explicit handoffs fill holes left by shells and other tools without
  // write cards. Keep recorded actions and modification order authoritative.
  outputs.reverse()
  for (const path of links) {
    const key = normalizeOutputPath(path)
    if (!isDeliverablePath(key) || isScratchPath(key) || isRepoOutput(key, roots)) continue
    const id = managedArtifactId(key)
    if (id) {
      const item = artifacts?.get(id)
      if (item) outputs.push(artifactOutput(item, 'surfaced'))
    } else {
      outputs.push({ file_path: path, action: 'surfaced' })
    }
  }
  return uniqueOutputs(outputs, true)
}

function isRepoOutput(path: string, roots: string[]): boolean {
  if (!roots.length) return false
  if (inCheckout(path, roots)) return true
  // Relative repository docs can arrive without the checkout prefix.
  return !path.startsWith('/') && /\.(?:md|markdown)$/i.test(path)
    && !/(?:^|\/)(?:Workspace|memory-vault)\//.test(path)
}

/** Across turns a later edit supersedes an earlier creation. */
export function mergeTraceOutputs(lists: Iterable<TraceOutput[] | undefined>): TraceOutput[] {
  return uniqueOutputs(Array.from(lists).flatMap(list => list ?? []), false)
}

function uniqueOutputs(outputs: TraceOutput[], withinTurn: boolean): TraceOutput[] {
  const keys: string[] = []
  const merged: TraceOutput[] = []
  for (const output of outputs) {
    const key = normalizeOutputPath(output.file_path)
    if (!key) continue
    const at = keys.findIndex((k, i) => isSameOutputFile(k, key)
      || (!!output.artifactId && merged[i].artifactId === output.artifactId))
    if (at >= 0) {
      if (output.artifactId && !merged[at].artifactId) {
        merged[at] = { ...output, action: merged[at].action }
      }
      if (withinTurn && output.action && outputActionRank(output.action) > outputActionRank(merged[at].action)) {
        merged[at] = { ...merged[at], action: output.action }
      }
      continue
    }
    keys.push(key)
    merged.push(output)
  }
  return merged
}

// System temp roots (macOS resolves /tmp and /var/folders under /private).
const SCRATCH_ROOTS = ['/tmp/', '/private/tmp/', '/var/tmp/', '/private/var/tmp/', '/var/folders/', '/private/var/folders/']

/** True for a file under a system temp directory: an agent's scratch work,
 *  not something the chat produced for the user. */
export function isScratchPath(filePath: string): boolean {
  const path = normalizeOutputPath(filePath)
  return SCRATCH_ROOTS.some(root => path.startsWith(root))
}

/** The last two folders of a path, for a compact label (full path on hover). */
export function shortDirname(filePath: string): string {
  const parts = normalizeOutputPath(filePath).split('/').filter(Boolean)
  parts.pop()
  if (!parts.length) return ''
  return (parts.length > 2 ? '…/' : '') + parts.slice(-2).join('/')
}

/**
 * What a turn cost, as tokens in and out. Deliberately not the context-window
 * occupancy: the Chat details rail states that as a meter against the window's
 * size, so
 * repeating the bare percentage in a transcript footer gave the same number two
 * homes and no clearer meaning in either.
 */
export function formatTokenUsage(usage?: Record<string, unknown>): string {
  if (!usage) return ''
  const parts: string[] = []
  // This footer renders as HTML. Only a formatted count may enter the span.
  function append(value: unknown, label: string) {
    const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return
    parts.push(label.replace('{n}', () => `<span class="token-number">${count.toLocaleString(formatLocale.value)}</span>`))
  }
  append(usage.input_tokens ?? usage.inputTokens, t('{n} in'))
  append(usage.output_tokens ?? usage.outputTokens, t('{n} out'))
  if (!parts.length) return ''
  // "8 in / 1,915 out": the in/out pair already says these are tokens, and
  // the slash keeps them one unit beside the footer's other ` · ` facts.
  return parts.join(' / ')
}

/** One display part of a settled turn: an Activity trace segment or an
 *  earlier reply the server explicitly marked as completed. The turn's closing
 *  reply is never a part; the caller appends it with its outputs. */
export type TurnPart =
  | { kind: 'trace'; steps: ChatMessage[] }
  | { kind: 'assistant'; msg: ChatMessage }

/** Assistant prose step (not an Activity marker). Ignores `phase` so Claude
 *  mid-turn narration can still be found before we classify it. */
function isAssistantTextStep(
  m: Pick<ChatMessage, 'role' | 'tool_name'>,
): boolean {
  return (
    m.role === 'assistant'
    && m.tool_name !== '_activity'
    && m.tool_name !== '_thinking'
    && m.tool_name !== '_filecard'
  )
}

/**
 * Heuristic for Claude mid-turn progress narration (some providers stamp
 * `phase: commentary`). Validated against real Ciao multi-text turns:
 * fold "Now let me…", "Let me…", trailing-colon status lines; keep long
 * updates, blockers/decisions, and answer-shaped openings.
 *
 * Never apply this alone to the last text in a turn — callers must always
 * keep the final block visible (it can be a short clarifying question).
 */
const PROGRESS_OPENER_RE = /^(now\b|let me\b|i['']ll\b|i will\b|looking\b|checking\b|searching\b|reading\b|next\b|okay[,.]?\s*let|ok[,.]?\s*let|alright\b|updating\b|fixing\b|adding\b|writing\b|running\b|making\b|i['']m going\b|i am going\b|digging\b|inspecting\b|opening\b|creating\b|wiring\b|clean[,.]?\b|good[,.]?\b|got it\b)/i
const ANSWER_OPENER_RE = /^(Done|Fixed|Shipped|Merged|Implemented|Here['']s|Here is|Summary|Both moves|Half right)\b/i
const DECISION_RE = /\b(blocked|blocking|need your|your call|before i)\b/i
const MARKDOWN_ANSWER_RE = /^(#{1,3}\s|[-*]\s|\*\*[A-Z])/m

export function isProgressCommentary(content: string): boolean {
  const t = (content || '').trim()
  if (!t) return true

  // Keep substantive mid-turn updates.
  if (t.length >= 200) return false
  // Keep user-facing blockers / decisions at any length (can be short).
  if (DECISION_RE.test(t)) return false
  if (ANSWER_OPENER_RE.test(t)) return false
  if (MARKDOWN_ANSWER_RE.test(t)) return false

  const first = t.split('\n', 1)[0].trim()
  if (/:\s*$/.test(first) && t.length < 200) return true
  if (PROGRESS_OPENER_RE.test(first) && t.length < 250) return true
  return false
}

/** Index of the turn's user-facing final reply. Prefers the last non-progress
 *  assistant text (so a trailing "Now the docs:" after a real answer does not
 *  steal the final bubble); falls back to the last assistant text so a
 *  short clarifying question still surfaces. Returns -1 when none. */
export function findFinalAnswerIndex(
  buffer: Array<Pick<ChatMessage, 'role' | 'tool_name' | 'phase' | 'content' | 'timestamp'>>,
): number {
  let fallback = -1
  for (let k = buffer.length - 1; k >= 0; k--) {
    const m = buffer[k]
    if (!isAssistantTextStep(m)) continue
    if (m.phase === 'commentary') continue
    // History rows carry no `phase`, but the server stamps the turn's last
    // assistant text with its completion time. A stamped row is the delivered
    // closing reply only when no bookkeeping tool follows it, or when it is
    // not progress commentary. Progress-shaped text plus a trailing tool is
    // ongoing narration ("Now…", "Okay…", "Good…") and stays in Activity —
    // there is no earlier-final exception: an explicit earlier completion does
    // not turn later narration into an answer.
    if (
      fallback < 0
      && m.timestamp
      && (
        !buffer.slice(k + 1).some(r => r.tool_name === '_activity')
        || !isProgressCommentary(m.content || '')
      )
    ) return k
    if (fallback < 0) fallback = k
    if (m.phase === 'final_answer') return k
    if (!isProgressCommentary(m.content || '')) return k
  }
  return fallback
}

/** Split one turn's buffered steps into display parts, EXCLUDING the final
 *  reply at `finalIdx` (the caller appends that itself, with the turn's
 *  outputs attached).
 *
 *  Only an earlier assistant row the server explicitly marked completed
 *  (`phase: 'final_answer'`, no tool call) is a bubble: a hidden continuation
 *  (reload, or legacy code mode) separates two settled replies in one turn and the server
 *  tags the first so both stay visible. Every other step (mid-turn text,
 *  thinking, tool calls, file cards, and bookkeeping after the reply) forms
 *  ordered Activity trace segments around those bubbles, in buffer order.
 *  Never emits an empty trace. Pass `finalIdx < 0` when the turn produced no
 *  reply (in progress / interrupted / tools only): every step is then trace. */
export function buildTurnParts(buffer: ChatMessage[], finalIdx: number): TurnPart[] {
  if (finalIdx < 0) {
    return buffer.length ? [{ kind: 'trace', steps: buffer.slice() }] : []
  }
  const parts: TurnPart[] = []
  let steps: ChatMessage[] = []
  const flush = () => {
    if (steps.length) parts.push({ kind: 'trace', steps })
    steps = []
  }
  buffer.forEach((m, k) => {
    if (k === finalIdx) return
    if (m.role === 'assistant' && !m.tool_name && m.phase === 'final_answer') {
      flush()
      parts.push({ kind: 'assistant', msg: m })
      return
    }
    steps.push(m)
  })
  flush()
  return parts
}

export interface MetaPart {
  key: string
  text: string
  shortText?: string
  isImportant?: boolean
}

export function traceSummaryMetaParts(steps: ChatMessage[]): MetaPart[] {
  let agentCount = 0
  let toolCount = 0
  let textCount = 0
  let thinkingCount = 0
  let fileCount = 0
  for (const s of steps) {
    if (s.tool_name === '_activity') {
      toolCount += (s.activity?.count ?? 0) + s.content.split('\n').filter(Boolean).length
    } else if (s.tool_name === '_subagent' && s.subagent) {
      agentCount += 1
    } else if (s.tool_name === '_thinking') {
      thinkingCount += 1
    } else if (s.tool_name === '_filecard') {
      fileCount += 1
    } else if (s.role === 'assistant') {
      textCount += 1
    }
  }
  const parts: MetaPart[] = []
  if (agentCount) {
    parts.push({
      key: 'agents',
      text: agentCount === 1 ? t('1 subagent') : t('{n} subagents').replace('{n}', String(agentCount)),
      isImportant: true,
    })
  }
  if (thinkingCount) {
    parts.push({
      key: 'thoughts',
      text: thinkingCount === 1 ? t('1 thought') : t('{n} thoughts').replace('{n}', String(thinkingCount)),
      shortText: t('{n} th').replace('{n}', String(thinkingCount))
    })
  }
  if (textCount) {
    parts.push({
      key: 'notes',
      text: textCount === 1 ? t('1 note') : t('{n} notes').replace('{n}', String(textCount)),
      shortText: t('{n} n').replace('{n}', String(textCount))
    })
  }
  if (toolCount) {
    parts.push({
      key: 'tools',
      text: toolCount === 1 ? t('1 tool call') : t('{n} tool calls').replace('{n}', String(toolCount)),
      shortText: toolCount === 1 ? t('1 tool') : t('{n} tools').replace('{n}', String(toolCount)),
      isImportant: true
    })
  }
  if (fileCount) {
    parts.push({
      key: 'files',
      text: fileCount === 1 ? t('1 file') : t('{n} files').replace('{n}', String(fileCount)),
      shortText: t('{n} f').replace('{n}', String(fileCount))
    })
  }
  return parts
}


/* ------------------------------------------------------------------ *
 * Presentation helpers for one trace row.
 *
 * These were private to `ChatPanel.vue` until the completed-turn Activity
 * row moved into `ChatTurnActivity.vue`; both the live trace and the
 * completed trace render the same rows, so the helpers live here rather
 * than being duplicated or passed down as props.
 * ------------------------------------------------------------------ */

/** Split an `_activity` step's body into the non-empty lines it renders as. */
export function activityLines(content: string): string[] {
  return content.split('\n').map(line => line.trim()).filter(Boolean)
}

/** A trace line a subagent produced: the server prefixes those with `↳`. */
export function isSubagentLine(line: string): boolean {
  return line.trimStart().startsWith('↳')  // ↳
}

/** Images open in the image viewer; everything else (markdown, code, config,
 *  plain text) goes through `open`. Binary formats the viewer doesn't render
 *  (PDF, docx, xlsx, pptx, zip) fall through to `open`, which will 415 and
 *  show a clear error. */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico|tiff?)$/i

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXT_RE.test(filePath)
}

export function fileCardBasename(filePath: string): string {
  if (!filePath) return ''
  const cleaned = filePath.replace(/[/\\]+$/, '')
  const slash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned
}

export function fileCardDirname(filePath: string): string {
  if (!filePath) return ''
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return slash > 0 ? filePath.slice(0, slash) : ''
}

/** Subset of `AppIconName` a file card can use. Kept as a literal union so
 *  `lib/` stays free of Vue imports; `AppIcon` accepts all three. */
export type FileCardIcon = 'image' | 'doc' | 'file'

// Emoji cannot inherit currentColor, so file glyphs are SVG names now; see
// docs/DESIGN_SYSTEM.md rule S4.
export function fileCardIcon(filePath: string): FileCardIcon {
  if (isImageFilePath(filePath)) return 'image'
  if (/\.(md|markdown|txt)$/i.test(filePath)) return 'doc'
  if (/\.(pdf|docx?|xlsx?|pptx?)$/i.test(filePath)) return 'doc'
  return 'file'
}


/* ------------------------------------------------------------------ *
 * Tool usage for the Chat details rail: which skills and MCP
 * tools a chat's turns called, read from the same activity lines the
 * trace renders ("<icon> <ToolName> <summary>", subagent lines prefixed
 * with ↳). Both providers write that shape; they differ in naming:
 *   Claude Code  Skill <name>          mcp__<server>__<tool>
 *   opencode     skill {"id": ...}     <server>_<tool> (no fixed separator)
 * opencode's MCP names cannot be split into server and tool reliably, so
 * they are reported by their full tool name.
 * ------------------------------------------------------------------ */

export interface UsageEntry {
  name: string
  count: number
  /** For an MCP server: the tools it was called with, most used first. */
  tools?: string[]
}

export interface ToolUsage {
  skills: UsageEntry[]
  mcp: UsageEntry[]
}

// opencode's own tools. Anything else with an underscore is an MCP tool.
const OPENCODE_BUILTIN_TOOLS = new Set([
  'read', 'write', 'edit', 'multiedit', 'patch', 'bash', 'grep', 'glob', 'list',
  'webfetch', 'websearch', 'codesearch', 'todowrite', 'todoread', 'task',
  'skill', 'lsp', 'question', 'invalid', 'batch',
])

function parseToolLine(line: string): { name: string; summary: string } | null {
  const tokens = line.trim().replace(/^↳\s*/, '').split(/\s+/)
  const at = tokens.findIndex(token => /^[A-Za-z_][\w.:-]*$/.test(token))
  if (at < 0) return null
  return { name: tokens[at], summary: tokens.slice(at + 1).join(' ').trim() }
}

function skillNameFrom(summary: string): string {
  if (!summary) return ''
  if (summary.startsWith('{')) {
    try {
      const parsed = JSON.parse(summary) as Record<string, unknown>
      const name = parsed.name ?? parsed.skill ?? parsed.id
      return typeof name === 'string' ? name.trim() : ''
    } catch {
      return ''
    }
  }
  return summary.split(/\s+/)[0] ?? ''
}

function bump(map: Map<string, number>, key: string): void {
  if (key) map.set(key, (map.get(key) ?? 0) + 1)
}

export function collectToolUsage(lines: Iterable<string>): ToolUsage {
  const skills = new Map<string, number>()
  const mcp = new Map<string, number>()
  const mcpTools = new Map<string, Map<string, number>>()
  const bumpTool = (server: string, tool: string) => {
    const label = formatConnectorLabel(server)
    bump(mcp, label)
    const tools = mcpTools.get(label) ?? new Map<string, number>()
    bump(tools, tool)
    mcpTools.set(label, tools)
  }
  for (const raw of lines) {
    const parsed = parseToolLine(raw)
    if (!parsed) continue
    const { name, summary } = parsed
    if (name === 'Skill' || name === 'skill') {
      bump(skills, skillNameFrom(summary))
      continue
    }
    // Grouped per server: which connector was used is the useful fact; the
    // individual tools are detail, kept for the row's tooltip.
    const claudeMcp = /^mcp__(.+?)__(.+)$/.exec(name)
    if (claudeMcp) {
      bumpTool(claudeMcp[1], claudeMcp[2])
      continue
    }
    if (name.includes('_') && name === name.toLowerCase() && !OPENCODE_BUILTIN_TOOLS.has(name)) {
      // opencode's `<server>_<tool>` has no fixed separator; the first
      // segment is the best available server name.
      const cut = name.indexOf('_')
      bumpTool(name.slice(0, cut), name.slice(cut + 1))
    }
  }
  const toEntries = (map: Map<string, number>): UsageEntry[] =>
    [...map.entries()]
      .map(([entryName, count]) => ({ name: entryName, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  return {
    skills: toEntries(skills),
    mcp: toEntries(mcp).map(entry => ({
      ...entry,
      tools: toEntries(mcpTools.get(entry.name) ?? new Map()).map(tool => tool.name),
    })),
  }
}

/**
 * A live step in words, from its activity line ("<icon> <Tool> <summary>"),
 * for the in-flight turn's summary row. Covers both providers' tool names;
 * anything unknown falls back to "<Tool> <summary>".
 */
export function describeToolStep(line: string): string {
  const parsed = parseToolLine(line.replace(/[`*]/g, ''))
  if (!parsed) return ''
  const { name, summary } = parsed
  const lower = name.toLowerCase()
  // The ACP adapter labels a call with its kind when the call has no input or
  // title, so the summary can just repeat the tool name. That is no detail.
  const detail = summary.toLowerCase() === lower ? '' : summary
  const base = (value: string) => value.split(/[\\/]/).filter(Boolean).pop() || value
  const first = detail.split(/\s+/)[0] || ''
  if (lower === 'read') return first ? t('Reading {name}').replace('{name}', () => base(first)) : t('Reading a file')
  if (['write', 'edit', 'multiedit', 'patch', 'notebookedit'].includes(lower)) {
    return first ? t('Editing {name}').replace('{name}', () => base(first)) : t('Editing a file')
  }
  if (lower === 'grep' || lower === 'glob' || lower === 'codesearch') return detail ? t('Searching {name}').replace('{name}', () => detail) : t('Searching')
  if (lower === 'websearch') return detail ? t('Searching the web for {query}').replace('{query}', () => detail) : t('Searching the web')
  if (lower === 'webfetch') return detail ? t('Reading {name}').replace('{name}', () => detail) : t('Reading a web page')
  if (lower === 'bash') return detail || t('Running a command')
  if (lower === 'agent' || lower === 'task' || lower === 'subagent') {
    return detail ? t('Subagent: {name}').replace('{name}', () => detail) : t('Running a subagent')
  }
  if (lower === 'skill') {
    // A skill named "skill" is the echoed tool name, not a name.
    const skill = skillNameFrom(detail)
    return skill && skill.toLowerCase() !== 'skill' ? t('Using the {name} skill').replace('{name}', () => skill) : t('Using a skill')
  }
  if (lower === 'todowrite' || lower === 'taskcreate' || lower === 'taskupdate') return t('Updating the plan')
  // Claude Code's deferred-tool loader: plumbing, not a step worth naming.
  if (lower === 'toolsearch') return t('Loading tools')
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  if (mcp) return `${mcp[1]} · ${mcp[2].replace(/_/g, ' ')}`
  return detail ? `${name} ${detail}` : name
}

const PERMISSION_LINE_PREFIX = '\u{1F6A7} Permission: '
/** The trace line a permission request paints. The store writes it and the live label reads it, so both must use this. */
export function permissionActivityLine(toolName: string, message: string): string {
  return `${PERMISSION_LINE_PREFIX}${toolName} - ${message}`
}
export function isPermissionActivityLine(line: string): boolean {
  return line.trim().startsWith(PERMISSION_LINE_PREFIX)
}
/** Select the newest unfinished call or open permission (#1618) for both the label and its transition key. */
export function liveToolStep(
  lines: string[],
  ids: ReadonlyArray<string | undefined> | undefined,
  openPermissionLines: ReadonlySet<string>,
  deniedToolUseIds: ReadonlySet<string>,
  completedIds?: ReadonlySet<string>,
) {
  for (let at = lines.length - 1; at >= 0; at--) {
    const line = lines[at]
    const id = ids?.[at]
    if (isPermissionActivityLine(line)) {
      if (!openPermissionLines.has(line.trim())) continue
    } else if (id && (completedIds?.has(id) || (at < lines.length - 1 && deniedToolUseIds.has(id)))) continue
    return { label: describeToolStep(line), key: `${at}:${id || 'line'}` }
  }
  return { label: '', key: '' }
}

/** True when the turn's chosen reply is narration cut off by reasoning, i.e.
 *  the turn was interrupted mid-thought and the text is not a real answer. A
 *  substantive or delivered reply followed by a reasoning-only step (OpenCode
 *  reasoning models emit one after the answer) is still the answer. */
export function isInterruptedTail(
  finalMsg: Pick<ChatMessage, 'phase' | 'content' | 'timestamp'>,
  trailing: Array<Pick<ChatMessage, 'tool_name'>>,
): boolean {
  if (!trailing.some(m => m.tool_name === '_thinking')) return false
  if (finalMsg.phase === 'final_answer') return false
  // The server stamps a timestamp on the closing row of a completed turn, so a
  // stamped row is a delivered reply however it opens.
  if (finalMsg.timestamp) return false
  return isProgressCommentary(finalMsg.content || '')
}
