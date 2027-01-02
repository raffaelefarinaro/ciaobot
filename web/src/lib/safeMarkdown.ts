import { t } from '../i18n'
import DOMPurify from 'dompurify'
import { Marked, Renderer, type Tokens } from 'marked'

import { isAppRouteHref } from './appLinks'
import { isImageFilePath } from './chatActivity'
import { CODE_BLOCK_CLASS, codeCopyButtonHtml } from './codeCopy'
import { linkifyChatIds } from './chatLinks'
import { COMMENT_TAGS } from './commentContext'
import {
  type FileMentionTargets,
  findFileMentionSpans,
  hasKnownFileExtension,
  isDeliverablePath,
  isFolderLinkPath,
  isPlausibleFilePath,
  linkifyHtml,
  runMentionSpans,
} from './filePaths'
import { isLoopbackPage } from './loopback'
import { DEAD_LINK_OPENABLE_CLASS, DEAD_LINK_PATH_ATTR } from './openWorkspaceFile'
import { buildMarkdownIndex, joinRelative, resolveVaultLinkTarget, vaultNoteRefFromHref } from './vaultLinks'

type FileMarkdownOptions = {
  resolveImageSrc: (href: string) => string
  filePath?: string
  markdownPaths?: string[]
  openLocal?: boolean
}

/** Per-render options for a transcript render. */
type RenderOptions = {
  /** May a refused `file:` link become an openable button? */
  openLocal?: boolean
  /** Chat transcripts open images in the viewer, never inside the reply. */
  chatId?: string
  /**
   * Confirmed mentions to link (see `collectAssistantFileMentions`). Undefined
   * keeps the legacy inference; a map, even an empty one, links only known
   * touched paths plus the mentions it names exactly.
   */
  fileMentionTargets?: FileMentionTargets
  artifactPaths?: ReadonlyMap<string, string>
}

const MARKDOWN_OPTIONS = { breaks: true }

// The class a refused link is rendered as: inert text, not an anchor.
const DEAD_LINK_CLASS = 'markdown-dead-link'

/**
 * Whether the render in progress may turn a refused `file:` link into a
 * button the engine can open. Set for the duration of one render, from the
 * opt-in its caller passes.
 *
 * A module-level flag is safe here because the markdown parsers are
 * synchronous: every renderer callback that reads it fires inside the
 * caller's `parse()` call, and no render awaits anything, so the single
 * thread of the page cannot run another render in between. Each render sets
 * the flag on entry and clears it in a `finally`, so no render can see
 * another one's opt-in.
 */
let openLocalFiles = false
// Only assistant transcripts delegate explicit local deliverables to the viewer.
let chatFileViewer = false

/**
 * Whether a link target can be followed. The sanitizer's own URI policy
 * decides, so the two cannot drift apart: it keeps relative paths,
 * fragments and the ordinary web schemes, and drops `file:`, `data:`,
 * `javascript:` and every other scheme it does not know.
 */
function isUsableHref(href: string | null | undefined): boolean {
  const value = (href || '').trim()
  if (!value) return false
  return DOMPurify.isValidAttribute('a', 'href', value)
}

/**
 * The path a `file:` link points at, or '' when the target is not a file.
 *
 * The scheme is dropped and the path is kept, so the reader can still copy
 * it. An authority is part of the path: `file://server/share` is
 * `//server/share`, not `/share`.
 */
function localPathOf(target: string): string {
  if (!/^file:/i.test(target)) return ''
  let path = target.slice('file:'.length)
  let authority = ''
  if (path.startsWith('//')) {
    const rest = path.slice(2)
    const slash = rest.indexOf('/')
    authority = slash === -1 ? rest : rest.slice(0, slash)
    path = slash === -1 ? '' : rest.slice(slash)
  }
  try {
    path = decodeURIComponent(path)
  } catch {
    // Shown as written when it is not valid percent-encoding.
  }
  if (authority) return `//${authority}${path}`
  // A Windows path keeps its drive letter: `file:///C:/notes` is `C:/notes`.
  return path.replace(/^\/([A-Za-z]:)/, '$1')
}

/**
 * A link the sanitizer will drop: the label stays readable, and a file path
 * stays visible as text the reader can copy. The path goes inside the
 * anchor, whose content `linkifyHtml` skips.
 *
 * A dead link whose target is a local path is not dead after all — but only
 * where the surface opted in (`openLocal`) *and* the app runs on the engine's
 * own machine. There it becomes a clickable button: a readable label and a
 * visible, copyable path, and a click that asks the engine to open the path
 * with the OS default application. The affordance exists only there, because
 * that is the only machine the app can open anything on: elsewhere (a phone,
 * another computer on the LAN) the link stays inert text, because
 * `POST /api/workspace-open` is refused to a remote caller.
 */
function deadLinkHtml(renderer: Renderer, token: Tokens.Link): string {
  const label = renderer.parser.parseInline(token.tokens)
  const path = localPathOf(token.href)
  // A path the engine can open. `file://myhost` is a machine name, not a
  // file: it keeps the plain inert anchor.
  if (path && openLocalFiles && isLoopbackPage() && !/^\/\/[^/]+$/.test(path)) {
    return (
      `<button type="button" class="${DEAD_LINK_CLASS} ${DEAD_LINK_OPENABLE_CLASS}"`
      + ` ${DEAD_LINK_PATH_ATTR}="${escapeAttr(path)}" title="${escapeAttr(t('Open on this computer'))}">`
      + `${label} (${escapeAttr(path)})</button>`
    )
  }
  const shown = path ? ` (${escapeAttr(path)})` : ''
  return `<a href="${escapeAttr(token.href)}">${label}${shown}</a>`
}

const chatMarkdownRenderer = new Renderer()
chatMarkdownRenderer.table = function table(token: Tokens.Table): string {
  return [
    `<div class="markdown-table-scroll" role="region" aria-label="${escapeAttr(t('Scrollable table'))}" tabindex="0">`,
    Renderer.prototype.table.call(this, token),
    '</div>',
  ].join('')
}

// Fenced blocks get a wrapper plus a copy button in the markup itself: chat
// markdown is injected with v-html, so the affordance has to come from the
// renderer and be driven by delegation (see lib/codeCopy.ts).
chatMarkdownRenderer.code = function code(token: Tokens.Code): string {
  // A header strip names the language (the fence's first word, when given)
  // and holds the copy button, so the block reads as one card.
  const lang = (token.lang || '').trim().split(/\s+/)[0] || ''
  const label = lang.replace(/[^\w+#.-]/g, '').slice(0, 24)
  return [
    `<div class="${CODE_BLOCK_CLASS}">`,
    '<div class="code-block-head">',
    `<span class="code-block-lang">${label}</span>`,
    codeCopyButtonHtml(),
    '</div>',
    Renderer.prototype.code.call(this, token),
    '</div>',
  ].join('')
}

/**
 * The workspace file a chat link points at, or '' when it is an ordinary link.
 *
 * An agent that writes `[`notes.md`](personal/memory-vault/notes.md)` means the
 * file, not a web page. Left to the default renderer that became a plain
 * relative anchor which `withExternalLinkAttrs` then opened in a new tab, so
 * clicking it resolved the path against the current route and loaded
 * `http://<host>/chat/personal/memory-vault/notes.md` in a browser instead of
 * opening the note in the preview panel.
 *
 * Both halves have to look like a file: the href so `../notes.md` and
 * `Workspace/notes.md` qualify, and its basename so a relative *web* link
 * ("example.com/page") is left alone. A folder (`exports/sloth-v5`, `exports/`)
 * is a workspace link too; the click asks the engine whether it is one.
 */
function chatFileHref(href: string): string {
  const raw = (href || '').trim()
  // An explicit local file URL is unambiguous. Pass only its decoded path
  // to the viewer, never an authority or a navigable file: href.
  if (chatFileViewer && /^file:\//i.test(raw)) {
    const path = localPathOf(raw.split(/[?#]/, 1)[0])
    if (/^\/(?!\/)/.test(path) && !/[\x00-\x1f\\]/.test(path) && isDeliverablePath(path)) return path
    return ''
  }
  // Keep root-relative web routes, fragments and other schemes as links.
  if (!raw || raw.startsWith('#') || raw.startsWith('/')) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return ''
  const path = raw.split('#')[0].split('?')[0]
  if (!path) return ''
  let decoded = path
  try {
    decoded = decodeURIComponent(path)
  } catch {
    decoded = path
  }
  // Left to the default renderer a folder became a relative anchor that
  // withExternalLinkAttrs opened in a new window on the PWA's own URL.
  if (isFolderLinkPath(decoded)) return decoded.replace(/[/\\]+$/, '')
  const base = decoded.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || ''
  if (!isPlausibleFilePath(decoded) || !isPlausibleFilePath(base)) return ''
  // `[docs](anthropic.com)` is a schemeless site link, not a file: one segment
  // whose dotted suffix satisfies every shape test above. Claiming it rendered
  // a file-link to a workspace path that does not exist, and the click then
  // went nowhere because `withExternalLinkAttrs` skips file links. A dotted
  // single segment therefore has to carry an extension the viewer can open;
  // `Makefile` (no dot) and `.gitignore` (dotfile) still qualify.
  const dotted = base.includes('.') && !base.startsWith('.')
  if (dotted && !/[/\\]/.test(decoded) && !hasKnownFileExtension(base)) return ''
  return decoded
}

/** Explicit local destinations only. The Markdown lexer skips code samples and
 * handles escaped paths, reference-style links and embedded images. */
export function replyFileLinks(text: string): string[] {
  if (!text.includes(']')) return []
  const paths: string[] = []
  try {
    chatMarkdownParser.walkTokens(chatMarkdownParser.lexer(liftCommentReferences(text).text), token => {
      if (token.type !== 'link' && token.type !== 'image') return
      const path = chatFileHref(token.href)
      if (!path || /[\\:\x00-\x1f?#]/.test(path) || /^(?:\/|~)/.test(path)) return
      const parts = path.split('/')
      if (parts.some(part => !part || (part.startsWith('.') && part !== '.'))) return
      if (parts.length > 1 && /^(?:[\w-]+\.)+[a-z]+$/i.test(parts[0])) return
      paths.push(path)
    })
  } catch {
    // A malformed answer must not prevent the rest of the transcript rendering.
    return []
  }
  return paths
}

/**
 * A note's folder link, resolved against the note's own folder. null when the
 * link is not a folder; '' when it is a folder that cannot be named from here.
 */
function folderLinkTarget(href: string, notePath: string): string | null {
  const raw = (href || '').trim().split('#')[0].split('?')[0]
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    decoded = raw
  }
  if (!isFolderLinkPath(decoded)) return null
  const rel = decoded.replace(/[/\\]+$/, '')
  const note = notePath.replace(/:\d+$/, '')
  const slash = note.lastIndexOf('/')
  if (slash < 0) return rel
  const joined = joinRelative(note.slice(0, slash + 1), rel)
  // `../..` out of a shallow note collapses to '': not a folder we can name.
  if (!joined) return ''
  return note.startsWith('/') ? `/${joined}` : joined
}

// Emit the same `a.file-link` shape the path linkifier and the note viewer
// already produce, so the delegated click handler opens it in the panel.
// A bare URL is its own label, and a long one (a prefilled issue link, a
// search URL) used to fill the bubble with percent-encoding. Show the host
// and the start of the path; the full URL stays in href and the tooltip.
const LONG_BARE_LINK = 64

function shortLinkLabel(href: string): string {
  try {
    const url = new URL(href)
    const path = decodeURIComponent(url.pathname).replace(/\/$/, '')
    const tail = path.length > 28 ? `${path.slice(0, 28)}…` : path
    return `${url.host}${tail}${url.search || url.hash ? (tail.endsWith('…') ? '' : '…') : ''}`
  } catch {
    return `${href.slice(0, LONG_BARE_LINK - 1)}…`
  }
}

chatMarkdownRenderer.link = function link(this: Renderer, token: Tokens.Link): string {
  const target = chatFileHref(token.href)
  if (!target) {
    if (token.text === token.href && token.href.length > LONG_BARE_LINK && /^https?:\/\//i.test(token.href)) {
      return `<a href="${escapeAttr(token.href)}" title="${escapeAttr(token.href)}">${escapeAttr(shortLinkLabel(token.href))}</a>`
    }
    // A target the sanitizer drops is inert text, not a link.
    if (!isUsableHref(token.href)) return deadLinkHtml(this, token)
    return Renderer.prototype.link.call(this, token)
  }
  const label = this.parser.parseInline(token.tokens)
  return `<a class="file-link" href="#" data-file-path="${escapeAttr(target)}">${label}</a>`
}

// A code span that is nothing but one URL is a link the agent wrapped in
// backticks (`https://github.com/foo`). Marked autolinks a bare URL in prose
// but a code span is literal text, so it rendered as dead monospace. It keeps
// its code styling and gains the same external-link treatment as any other
// anchor (`withExternalLinkAttrs`). A fenced block is a different token
// (`code`), so URLs inside one stay plain text; so does a span that holds
// anything besides the URL.
const CODE_SPAN_URL = /^https?:\/\/[^\s<>`]+$/i

chatMarkdownRenderer.codespan = function codespan(this: Renderer, token: Tokens.Codespan): string {
  const code = Renderer.prototype.codespan.call(this, token)
  const url = token.text.trim()
  if (!CODE_SPAN_URL.test(url) || !isUsableHref(url)) return code
  return `<a href="${escapeAttr(url)}">${code}</a>`
}

const chatMarkdownParser = new Marked({
  ...MARKDOWN_OPTIONS,
  renderer: chatMarkdownRenderer,
})

function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    // Allow the inert custom elements used to wrap quoted "comment" context
    // (see lib/commentContext.ts) so they survive into the chat bubble and can
    // be styled as quote cards, instead of being stripped to bare text.
    ADD_TAGS: [...COMMENT_TAGS],
    // `data-chat-id` is the raw id of a conversation a message references
    // (see lib/chatLinks.ts). It is named explicitly: the allowlist is not
    // widened to every data attribute.
    // `data-local-path` is the local path of an openable dead link (see
    // lib/openWorkspaceFile.ts): the engine opens it, the browser never
    // navigates to it.
    ADD_ATTR: [
      'target',
      'rel',
      'loading',
      'data-file-path',
      'data-local-path',
      'data-line',
      'data-chat-id',
    ],
    FORBID_ATTR: ['style'],
  })
}

function withExternalLinkAttrs(html: string): string {
  return html.replace(/<a\s+([^>]*?)>/gi, (match, attrs) => {
    if (/\btarget\s*=/i.test(attrs)) return match
    // A file link is handled in-app by the delegated click handler; a
    // `target="_blank"` on it would be a second, wrong answer to the click.
    if (/\bclass\s*=\s*"[^"]*\bfile-link\b/i.test(attrs)) return match
    // So is a link into the app (lib/appLinks.ts): a new tab would open a
    // second copy of the app instead of the task.
    const href = /\bhref\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? ''
    // Marked HTML-escapes ampersands in query strings (`&amp;`). Decode only
    // that serialization detail for route classification; keep the escaped
    // href in the rendered HTML for the browser and sanitizer.
    if (isAppRouteHref(href.replace(/&amp;/gi, '&'))) return match
    return `<a ${attrs} target="_blank" rel="noopener noreferrer">`
  })
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// Validate at click time too: raw HTML can supply its own data attributes.
export function isChatImageSource(src: string): boolean {
  return /^\/api\/images\/[\w-][\w.-]*$/.test(src) || /^data:image\/(?:png|gif|jpe?g|webp);base64,/i.test(src)
}

// Work on sanitized, inert markup so Markdown, raw HTML and linked thumbnails
// all follow the same rule without fetching pixels or nesting links.
function replaceChatImage(img: HTMLImageElement): void {
  const src = img.getAttribute('src') || ''
  const name = img.alt.trim() || img.title || t('Image')
  if (img.closest('a,button')) {
    img.replaceWith(name)
    return
  }
  const link = document.createElement('a')
  link.textContent = name
  if (img.title) link.title = img.title
  let path = chatFileHref(src)
  if (src.startsWith('/api/workspace-image?')) path = new URLSearchParams(src.split('?')[1]).get('path') || ''
  else if (/^\/(?!\/|api\/)/.test(src)) {
    try { path = decodeURIComponent(src.split(/[?#]/)[0]) } catch { path = '' }
  }
  if (path && isImageFilePath(path)) {
    link.href = '#'
    link.className = 'file-link'
    link.dataset.filePath = path
    if (!img.alt.trim()) link.textContent = path.split('/').pop() || name
  } else if (isChatImageSource(src)) {
    link.href = '#'
    link.className = 'chat-image-link'
    link.dataset.imageSrc = src
  } else if (/^https?:\/\//i.test(src)) {
    link.href = src
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
  } else {
    img.replaceWith(name)
    return
  }
  img.replaceWith(link)
}

/**
 * Replace the anchors the sanitizer left without a target. An anchor with no
 * href is not a link but still looks like one — the panes paint `a` with the
 * accent colour and an underline — so it becomes plain text, with the inline
 * formatting it was written with.
 *
 * Only anchors are walked: a dead link that the engine can open is already a
 * button (see `deadLinkHtml`), and this pass must leave it alone.
 *
 * This runs last, after `linkifyHtml`: that pass skips the content of an
 * anchor, so a dead link's label is never turned into a workspace file link.
 */
function neutralizeDeadAnchors(html: string, chat = false): string {
  const images = chat && html.includes('<img')
  if (!images && !html.includes('<a')) return html
  const template = document.createElement('template')
  template.innerHTML = html
  if (images) template.content.querySelectorAll('img').forEach(replaceChatImage)
  const anchors = Array.from(template.content.querySelectorAll('a'))
  let changed = images
  for (const anchor of anchors) {
    if (isUsableHref(anchor.getAttribute('href'))) continue
    changed = true
    const span = document.createElement('span')
    span.className = DEAD_LINK_CLASS
    const title = anchor.getAttribute('title')
    if (title) span.setAttribute('title', title)
    span.innerHTML = anchor.innerHTML
    anchor.replaceWith(span)
  }
  return changed ? template.innerHTML : html
}

// No chat is known unless the caller says so: the renderers are used by
// panes that have no chat list of their own.
const NO_KNOWN_CHATS: ReadonlyMap<string, string> = new Map()

// User-typed text is shown as typed: raw HTML is escaped to text instead of
// being parsed (issue #867). The one exception is the four comment tags the
// app writes itself (lib/commentContext.ts), which render as quote cards.
const COMMENT_TAG_NAMES = COMMENT_TAGS.join('|')
const NON_COMMENT_LT = new RegExp(`<(?!/?(?:${COMMENT_TAG_NAMES})>)`, 'gi')
const COMMENT_TAG_ANY = new RegExp(`</?(?:${COMMENT_TAG_NAMES})>`, 'i')

const COMMENT_REFERENCE_SPAN = /<user-comment-reference>[\s\S]*?<\/user-comment-reference>/g
const COMMENT_TAG_SPLIT = new RegExp(`(</?(?:${COMMENT_TAG_NAMES})>)`, 'i')

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
}

/**
 * One comment-reference block as HTML. The contents are plain text: a quoted
 * selection is what the reader selected, not markdown to render. Whitespace
 * between the child tags is dropped and the newlines at the edges of a quote
 * or note are trimmed, so `pre-wrap` shows no phantom blank lines.
 */
function commentReferenceHtml(block: string): string {
  const parts = block.split(COMMENT_TAG_SPLIT)
  let out = ''
  let open = ''
  for (const part of parts) {
    const tag = COMMENT_TAG_SPLIT.test(part) ? part.toLowerCase() : ''
    if (tag) {
      open = tag.startsWith('</') ? '' : tag.slice(1, -1)
      out += tag
      continue
    }
    if (!part.trim()) continue
    const text = escapeText(part.replace(/^\n+|\n+$/g, ''))
    // Lines after the note (the attachment lines) keep their line breaks.
    out += open ? text : text.replace(/\n/g, '<br>')
  }
  return out
}

let liftCounter = 0

/**
 * Take every complete comment-reference block out of the text before markdown
 * sees it: a blank line inside a quoted selection would otherwise end the
 * HTML block and let the rest, and every later block, be parsed as markdown.
 * `restore` puts each block back, as HTML, where its placeholder paragraph
 * ended up. An unclosed block is left in the text untouched.
 */
function liftCommentReferences(text: string): { text: string; restore: (html: string) => string } {
  const blocks: string[] = []
  const nonce = `${(liftCounter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const token = (i: number) => `CIAOCOMMENTREF${nonce}X${i}X`
  const lifted = text.replace(COMMENT_REFERENCE_SPAN, (block) => {
    blocks.push(block)
    return `\n\n${token(blocks.length - 1)}\n\n`
  })
  if (!blocks.length) return { text, restore: (html) => html }
  return {
    text: lifted,
    restore(html) {
      let result = html
      blocks.forEach((block, i) => {
        const t = token(i)
        const paragraph = `<p>${t}</p>`
        result = result.includes(paragraph)
          ? result.replace(paragraph, () => commentReferenceHtml(block))
          : result.replace(t, () => escapeText(block))
      })
      return result
    },
  }
}

/**
 * Render a message for the transcript.
 *
 * `knownChats` maps the ids of the reader's own conversations to their human
 * titles. A reference to one of them becomes a link to the conversation,
 * under its title, before the external attributes are added — so it keeps
 * the app's own link shape: this tab, no `target="_blank"`.
 *
 * `openLocal` opts this surface into the openable dead link: a refused
 * `file:` link becomes a button that asks the engine to open the path. Only
 * a surface whose click chain handles that button (the delegated
 * `handleOpenLocalFileClick`) may opt in — a control that looks clickable and
 * does nothing is the very defect the inert text replaced.
 */
export function renderMarkdown(
  text: string,
  knownPaths: string[] = [],
  knownChats: ReadonlyMap<string, string> = NO_KNOWN_CHATS,
  opts: RenderOptions = {},
): string {
  openLocalFiles = !!opts.openLocal
  chatFileViewer = !!opts.chatId
  try {
    const lifted = liftCommentReferences(text)
    const html = lifted.restore(chatMarkdownParser.parse(lifted.text) as string)
    const linked = linkifyChatIds(html, knownChats)
    return neutralizeDeadAnchors(
      linkifyHtml(sanitizeHtml(withExternalLinkAttrs(linked)), knownPaths, opts.fileMentionTargets, opts.artifactPaths),
      !!opts.chatId,
    )
  } catch {
    return neutralizeDeadAnchors(sanitizeHtml(text), !!opts.chatId)
  } finally {
    chatFileViewer = false
    openLocalFiles = false
  }
}

// The chat renderer's markup with raw HTML dropped. Raw HTML is removed before
// the DOM parse, where the token it came from is no longer visible.
const mentionRenderer = new Renderer()
Object.assign(mentionRenderer, {
  table: chatMarkdownRenderer.table,
  code: chatMarkdownRenderer.code,
  codespan: chatMarkdownRenderer.codespan,
  link: chatMarkdownRenderer.link,
})
mentionRenderer.html = () => ''

const mentionParser = new Marked({ ...MARKDOWN_OPTIONS, renderer: mentionRenderer })

const MENTION_TEXT_LIMIT = 32768
const MENTION_LIMIT = 200
// Elements whose text is never a candidate: existing anchors and buttons,
// images, scripts, styles, fenced code, and the quoted-comment cards.
const MENTION_SKIP_TAGS = new Set(['a', 'button', 'img', 'script', 'style', 'pre', ...COMMENT_TAGS])

function collectMentions(parent: Node, found: Set<string>): void {
  for (const child of Array.from(parent.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      for (const span of runMentionSpans(child.textContent ?? '', false, child.previousSibling, child.nextSibling)) {
        found.add(span.input)
      }
      continue
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue
    const el = child as Element
    if (MENTION_SKIP_TAGS.has(el.localName)) continue
    // An inline code span holding only text is one candidate: its whole text.
    if (el.localName === 'code' && Array.from(el.childNodes).every(n => n.nodeType === Node.TEXT_NODE)) {
      for (const span of findFileMentionSpans(el.textContent ?? '', true)) found.add(span.input)
      continue
    }
    collectMentions(el, found)
  }
}

/**
 * The file paths in an assistant message that could be linked, each exactly
 * as it is displayed (with a valid `:line`). Pure and request-free: the caller
 * confirms them with the engine and passes the answer to `renderMarkdown` as
 * `fileMentionTargets`. Empty for a message over the length cap, so a cut
 * path is never offered; at most `MENTION_LIMIT` unique entries, in order.
 */
export function collectAssistantFileMentions(text: string): string[] {
  if (text.length > MENTION_TEXT_LIMIT) return []
  openLocalFiles = false
  try {
    const lifted = liftCommentReferences(text)
    const html = lifted.restore(mentionParser.parse(lifted.text) as string)
    const template = document.createElement('template')
    template.innerHTML = sanitizeHtml(html)
    const found = new Set<string>()
    collectMentions(template.content, found)
    return [...found].slice(0, MENTION_LIMIT)
  } catch {
    return []
  } finally {
    openLocalFiles = false
  }
}

const userMarkdownRenderer = new Renderer()
Object.assign(userMarkdownRenderer, {
  table: chatMarkdownRenderer.table,
  code: chatMarkdownRenderer.code,
  codespan: chatMarkdownRenderer.codespan,
  link: chatMarkdownRenderer.link,
})
userMarkdownRenderer.html = function html(token: Tokens.HTML | Tokens.Tag): string {
  const escaped = token.text.replace(NON_COMMENT_LT, '&lt;')
  // Inline fragments sit inside a paragraph already. A block of raw HTML has
  // no paragraph, so give it one and keep its line breaks.
  if (!token.block || COMMENT_TAG_ANY.test(token.text)) return escaped
  return `<p>${escaped.replace(/\n+$/, '').replace(/\n/g, '<br>')}</p>`
}

const userMarkdownParser = new Marked({
  ...MARKDOWN_OPTIONS,
  renderer: userMarkdownRenderer,
})

// Queues show literal draft text. Keep Markdown delimiters visible, but
// exclude code and link labels from the same mention pass as sent messages.
export function queuedMentionHtml(text: string, chats: ReadonlyMap<string, string>): string {
  let html = escapeAttr(text)
  if (/[`~\[]|^(?: {4}|\t|>)/m.test(text)) {
    try {
      const tokens = userMarkdownParser.lexer(text)
      let output = ''
      for (const block of tokens) {
        let offset = 0
        let body = ''
        // Marked strips quote/list prefixes in nested code. If the literal
        // cannot be located, keep that block inert without hiding other rows.
        let literal = false
        userMarkdownParser.walkTokens([block], token => {
          if (!['code', 'codespan', 'link', 'image'].includes(token.type)) return
          const start = block.raw.indexOf(token.raw, offset)
          if (start < 0) { literal = true; return }
          body += escapeAttr(block.raw.slice(offset, start)) + `<code>${escapeAttr(token.raw)}</code>`
          offset = start + token.raw.length
        })
        output += literal ? `<code>${escapeAttr(block.raw)}</code>` : body + escapeAttr(block.raw.slice(offset))
      }
      html = output
    } catch { return `<code>${html}</code>` }
  }
  return linkifyChatIds(html, chats, true)
}

/**
 * Render a typed message. `openLocal` opts this surface into the openable
 * dead link; see `renderMarkdown` for who may opt in.
 */
export function renderUserMarkdown(
  text: string,
  knownPaths: string[] = [],
  knownChats: ReadonlyMap<string, string> = NO_KNOWN_CHATS,
  opts: RenderOptions & { chatMentions?: boolean } = {},
): string {
  openLocalFiles = !!opts.openLocal
  try {
    const lifted = liftCommentReferences(text)
    const html = lifted.restore(userMarkdownParser.parse(lifted.text) as string)
    const linked = linkifyChatIds(html, knownChats, opts.chatMentions)
    return neutralizeDeadAnchors(
      linkifyHtml(sanitizeHtml(withExternalLinkAttrs(linked)), knownPaths),
    )
  } catch {
    return escapeAttr(text)
  } finally {
    openLocalFiles = false
  }
}

/**
 * Render a note for the file viewer. `options.openLocal` opts this surface
 * into the openable dead link; see `renderMarkdown` for who may opt in.
 */
export function renderFileMarkdown(text: string, options: FileMarkdownOptions): string {
  // Cross-note links are relative markdown links (`[Mo](./People/Mo.md)`).
  // Left to the default renderer they would emit `<a href="./People/Mo.md">`,
  // and the viewer only intercepts `a.file-link` (`onMdClick`), so clicking one
  // would do nothing useful. The `link()` override below is what makes an
  // in-vault link navigate; it is not cosmetic.
  const filePath = options.filePath || ''
  const vaultPaths = filePath && options.markdownPaths?.length ? options.markdownPaths : null
  const linkIndex = vaultPaths ? buildMarkdownIndex(vaultPaths) : null
  const linkPathSet = vaultPaths ? new Set(vaultPaths) : null
  openLocalFiles = !!options.openLocal

  const renderer = {
    image({ href, title, text: alt }: { href: string; title: string | null; text: string }): string {
      const src = href ? options.resolveImageSrc(href) : ''
      const titleAttr = title ? ` title="${escapeAttr(title)}"` : ''
      return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt ?? '')}"${titleAttr} loading="lazy" />`
    },
    link(this: Renderer, token: Tokens.Link): string {
      // A target the sanitizer drops is inert text, not a link.
      if (!isUsableHref(token.href)) return deadLinkHtml(this, token)
      // A folder opens in the folder browser, not in a new window (fileViewer.openLink).
      const folder = folderLinkTarget(token.href, filePath)
      if (folder === '') {
        // Nothing to open, and a plain anchor would open a new window on the PWA's own URL.
        return `<span class="${DEAD_LINK_CLASS}">${this.parser.parseInline(token.tokens)}</span>`
      }
      if (folder) {
        const label = this.parser.parseInline(token.tokens)
        return `<a class="file-link" href="#" data-file-path="${escapeAttr(folder)}">${label}</a>`
      }
      if (!linkIndex || !linkPathSet) return Renderer.prototype.link.call(this, token)
      const ref = vaultNoteRefFromHref(token.href)
      // External URLs, absolute paths, in-page anchors and non-note targets
      // stay ordinary anchors.
      if (ref === null) return Renderer.prototype.link.call(this, token)
      const label = this.parser.parseInline(token.tokens)
      const target = resolveVaultLinkTarget(ref, filePath, linkIndex, linkPathSet)
      // A dangling link stays visibly non-clickable rather than becoming a
      // dead anchor that swallows the tap.
      if (!target) {
        return `<span class="vault-link-unresolved" title="${escapeAttr(token.href)}">${label}</span>`
      }
      return `<a class="file-link" href="#" data-file-path="${escapeAttr(target)}">${label}</a>`
    },
  }
  const parser = new Marked({ ...MARKDOWN_OPTIONS, renderer })
  try {
    return neutralizeDeadAnchors(sanitizeHtml(parser.parse(text) as string))
  } catch {
    return neutralizeDeadAnchors(sanitizeHtml(text))
  } finally {
    openLocalFiles = false
  }
}
