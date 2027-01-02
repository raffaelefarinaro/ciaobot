import { computed, h, ref, render, toValue, watch, type MaybeRefOrGetter } from 'vue'
import { useRouter } from 'vue-router'
import AppIcon, { type AppIconName } from '../components/AppIcon.vue'
import { t } from '../i18n'
import type { DraftMentions } from '../lib/draftMentions'
import { addToken, findTokens, maskCode, sortTokens, type TokenIndex } from '../lib/inlineTokens'
import type { SlashCommand } from '../lib/types'
import { useFileViewerStore } from '../stores/fileViewer'
import { useItemPeekStore } from '../stores/itemPeek'
import { useProjectStore } from '../stores/projects'
import type { MentionAgent, MentionFile, MentionProject, MentionTask } from './useMentionPicker'

interface Options {
  workspace: MaybeRefOrGetter<string>
  // The same chat-scoped catalogs supplied to the two composer pickers.
  commands: MaybeRefOrGetter<readonly SlashCommand[]>
  agents: MaybeRefOrGetter<readonly MentionAgent[]>
  files: MaybeRefOrGetter<readonly MentionFile[]>
  projects: MaybeRefOrGetter<readonly MentionProject[]>
  tasks: MaybeRefOrGetter<readonly MentionTask[]>
}

export interface MentionDetail {
  kind: 'Skill' | 'Command' | 'Agent'
  name: string
  description: string
}

type Target = MentionDetail
  | { kind: 'Project' | 'File'; name: string; path: string }
  | { kind: 'Task'; name: string; id: string; lane: string }

const icons: Record<Target['kind'], AppIconName> = {
  Skill: 'skill', Command: 'terminal', Agent: 'model', File: 'doc', Project: 'folder', Task: 'task',
}
const glyphs = new Map<AppIconName, Element>()

// v-html cannot mount components. Render the static AppIcon glyphs once, from
// setup: inside another component's render, Vue adds the icon's vnode to that
// component's block and later patches one glyph into another.
function glyph(name: AppIconName) {
  let icon = glyphs.get(name)
  if (!icon) {
    const host = document.createElement('span')
    render(h(AppIcon, { name, size: '1em' }), host)
    icon = host.firstElementChild!
    render(null, host)
    glyphs.set(name, icon)
  }
  return icon.cloneNode(true)
}

function control(token: string, target: Target) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'inline-mention'
  button.dataset.inlineMention = token
  const lane = target.kind === 'Task' ? target.lane : ''
  button.title = [t(target.kind), target.name, lane].filter(Boolean).join(' · ')
  button.setAttribute('aria-label', button.title)
  if ('description' in target) button.setAttribute('aria-haspopup', 'dialog')
  button.append(glyph(icons[target.kind]), target.name)
  if (lane) {
    const status = document.createElement('small')
    status.textContent = lane
    button.append(status)
  }
  return button
}

export function useInlineMentions(options: Options) {
  for (const name of [...Object.values(icons), 'comment' as const]) glyph(name)
  const router = useRouter()
  const store = useProjectStore()
  const peek = useItemPeekStore()
  const viewer = useFileViewerStore()
  const selected = ref('')

  const catalog = computed((previous?: {
    targets: Map<string, Target | null>; tokens: TokenIndex; unavailable: string; key: string
  }) => {
    const workspace = toValue(options.workspace)
    const targets = new Map<string, Target | null>()
    const tokens: TokenIndex = new Map()
    const unavailable = t('Task unavailable')
    function add(token: string, target: Target) {
      if (!target.name.trim() || token.length < 2) return
      if (targets.has(token)) {
        targets.set(token, null)
        return
      }
      targets.set(token, target)
      addToken(tokens, token)
    }
    if (workspace && store.activeWorkspace === workspace) {
      for (const row of toValue(options.commands)) {
        add(`/${row.name}`, {
          kind: row.source === 'skill' ? 'Skill' : 'Command',
          name: `/${row.name}`, description: row.description,
        })
      }
      for (const row of toValue(options.agents)) {
        if (row.name.includes('/')) continue
        const name = `@${row.name.trim()}`
        add(name, { kind: 'Agent', name, description: row.description?.trim() || t('Named agent') })
      }
      for (const row of toValue(options.projects)) {
        if (row.archived || row.completed || row.workspace !== workspace || !row.project_id) continue
        add(`@project/${row.project_id}`, { kind: 'Project', name: row.name, path: row.project_id })
      }
      for (const row of toValue(options.files)) {
        const path = row.vault_path.trim()
        if (!path || path.startsWith('task/') || path.startsWith('chat/') || path.startsWith('project/')) continue
        add(`@${path}`, { kind: 'File', name: path.split('/').pop()!, path })
      }
      for (const row of toValue(options.tasks)) {
        if (!row.lane || !row.id) continue
        add(`@task/${row.id}`, { kind: 'Task', id: row.id, name: row.title, lane: row.lane })
      }
    }
    // Workspace polls can replace all rows without changing any labels.
    // Keep the transcript cache valid and focused controls mounted.
    const key = JSON.stringify([workspace, unavailable, [...targets]])
    if (previous?.key === key) return previous
    sortTokens(tokens)
    return { targets, tokens, unavailable, key }
  })

  /** The same references in an unsent draft. A name equal to its token is
   * only tinted; `chats` maps the openable ids to their titles. */
  function draft(text: string, chats: ReadonlyMap<string, string>): DraftMentions {
    const items: DraftMentions['items'] = []
    if (!/[@/]\S/.test(text)) return { text, items }
    const masked = maskCode(text)
    const { targets, tokens } = catalog.value
    for (const { start, token } of findTokens(masked, tokens)) {
      const target = targets.get(token)
      if (target) items.push({
        start, end: start + token.length, label: target.name,
        icon: target.name === token ? undefined : glyph(icons[target.kind]),
      })
    }
    for (const { index, 0: token, 1: id } of masked.matchAll(/(?<![^\s([{<"'])@chat\/(chat-[0-9a-f]{8})(?![\w/\\-]|\.\w)/g)) {
      const title = chats.get(id)?.trim()
      if (title) items.push({ start: index, end: index + token.length, label: title, icon: glyph('comment') })
    }
    items.sort((a, b) => a.start - b.start)
    return { text, items }
  }

  /** Only pass completed, sanitized bubble HTML. Never scan attributes or
   * re-interpret catalog strings as markup. */
  function decorate(html: string, raw: string): string {
    if (!/(?:^|[>\s([“‘"'])[@/]\S/u.test(html)) return html
    const template = document.createElement('template')
    template.innerHTML = html
    const { targets, tokens, unavailable } = catalog.value
    let changed = false
    // The generic path linkifier can wrap a whole path or just the last
    // segment after a space. Rejoin only literal @ references from the source,
    // never a Markdown link label. Unknown @paths must lose the guessed link.
    for (const link of template.content.querySelectorAll<HTMLAnchorElement>('a.file-link[data-file-path]')) {
      const before = link.previousSibling
      if (!(before instanceof Text) || link.childElementCount || link.closest('code, pre, button')) continue
      const prefix = before.data.slice(before.data.lastIndexOf('@'))
      if (!prefix.startsWith('@') || !link.textContent) continue
      const literal = prefix + link.textContent
      if (/\s/.test(prefix) && targets.get(literal)?.kind !== 'File') continue
      if (!raw.includes(literal)) continue
      const index = before.data.length - prefix.length
      if (index && !/[\s([“‘"']/u.test(before.data[index - 1])) continue
      before.appendData(link.textContent)
      link.remove()
      changed = true
    }
    if (changed) template.content.normalize()
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT)
    const nodes: Text[] = []
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      if (!node.parentElement?.closest('pre, code, a, button, kbd, samp, textarea, svg, math, [role="link"]')) nodes.push(node)
    }
    for (const node of nodes) {
      const text = node.data
      let cursor = 0
      const fragment = document.createDocumentFragment()
      for (const { start: index, token } of findTokens(text, tokens)) {
        const target = targets.get(token)
        if (!target && !token.startsWith('@task/')) continue
        fragment.append(text.slice(cursor, index), target ? control(token, target) : unavailable)
        cursor = index + token.length
      }
      if (!cursor) continue
      fragment.append(text.slice(cursor))
      node.replaceWith(fragment)
      changed = true
    }
    return changed ? template.innerHTML : html
  }

  const detail = computed(() => {
    const target = selected.value && catalog.value.targets.get(selected.value)
    return target && 'description' in target ? target : null
  })
  function close() { selected.value = '' }
  watch(detail, value => { if (!value) close() })

  function handleClick(event: MouseEvent): boolean {
    const button = event.target instanceof Element
      ? event.target.closest<HTMLButtonElement>('button.inline-mention[data-inline-mention]') : null
    if (!button) return false
    event.preventDefault()
    event.stopPropagation()
    const token = button.dataset.inlineMention!
    const target = catalog.value.targets.get(token)
    // Raw assistant HTML can carry data attributes; a disguised button must
    // never open a different target than its visible label promises.
    if (!target || button.textContent !== target.name + (target.kind === 'Task' ? target.lane : '')) return true
    button.focus({ preventScroll: true })
    if (target.kind === 'Task') void peek.openTask(target.id)
    else if (target.kind === 'Project') void router.push({ name: 'project', params: { projectId: target.path } })
    // Project file listings already return viewer paths relative to the
    // workspace root (or absolute for external vaults), never the chat cwd.
    else if (target.kind === 'File') void viewer.openLink(target.path)
    else selected.value = token
    return true
  }

  return { catalog, decorate, draft, handleClick, detail, close }
}
