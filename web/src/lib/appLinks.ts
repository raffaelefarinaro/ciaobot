import { EXTENSION_SECTIONS, SETTINGS_NAV, TAB_ANCHORS } from './settingsNav'

/**
 * Links that point into the app itself rather than out of it.
 *
 * An agent writes `[Reply to Ivo](/tasks/<id>)` or `[Workspace settings](/settings/workspace)`
 * in a chat or a vault note, and the reader expects the task or page to open.
 * Rendered markdown gives every other anchor `target="_blank"`, and a vault
 * note's links are not intercepted at all, so without this an app link either
 * opened a second copy of the app in a new tab or reloaded this one.
 * Recognised hrefs keep no `target` and are routed in place by the click
 * handlers that already own rendered markdown.
 *
 * Only addresses with a stable, shareable meaning are listed. A task id is the
 * 32-hex record id `task_list` returns; a short prefix is not an id. A
 * conversation is named by its own id, `chat-` plus eight lowercase hex
 * characters. A page is an exact path — no query strings, no arbitrary
 * fragments, and no `/api`, `/ws` or protocol-relative addresses. Adding one is a
 * deliberate decision: an unknown or malformed address stays an ordinary
 * browser link.
 */
const PAGE_HREFS = [
  '/',
  '/tasks',
  '/artifacts',
  '/schedules',
  '/automations',
  '/automations/loops',
  '/automations/webhooks',
  '/memory',
  '/memory/map',
  '/memory/categories',
  '/memory/unsure',
  '/memory/skills',
  '/memory/queue',
  '/memory/queue?section=managed',
  '/memory/activity',
  '/memory/changes',
  '/memory/care',
]

// Settings tabs come from the sidebar's own rail, so a renamed tab cannot
// leave this list behind. `/settings/home` is the General tab by name; the shipped app links to `/settings#install-app`
// and both spellings land there.
const SETTINGS_HREFS = [
  '/settings',
  '/settings/extensions',
  ...SETTINGS_NAV.map(item => item.to),
  '/settings/home',
  '/settings/keyboard',
  ...TAB_ANCHORS.home.map(hash => `/settings${hash}`),
  ...Object.entries(TAB_ANCHORS).flatMap(([tab, hashes]) =>
    hashes.map(hash => `/settings/${tab}${hash}`)),
  // These sections have their own loading and focus handlers.
  '/settings/advanced#settings-ciaobot-folder',
  '/settings/providers#chat-providers',
  '/settings/workspace#workspace-name',
  '/settings/workspace#new-workspace',
  // Pages that became sections (router.ts redirects them). Older chats link to them.
  '/settings/appearance',
  '/settings/access',
  '/settings/workspaces',
  '/settings/workspaces#new-workspace',
  ...EXTENSION_SECTIONS.map(section => `/settings/${section.id}`),
]

const APP_ROUTE_HREFS = new Set([...PAGE_HREFS, ...SETTINGS_HREFS])
const TASK_HREF = /^\/tasks\/([0-9a-f]{32})$/
const TASK_DELETE_REVIEW_HREF = /^\/tasks\/([0-9a-f]{32})\?reviewDelete=([0-9a-f]{64})&reviewWorkspace=([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/
const REPO_LINK_REVIEW_HREF = /^\/project\/[A-Za-z0-9_-]{1,128}\?linkRepo=%2[fF](?:[A-Za-z0-9_.~-]|%[0-9a-fA-F]{2})+$/
const SCHEDULE_DRAFT_HREF = /^\/automations\/drafts\/([0-9a-f]{32})$/
const QUEUE_QUESTION_HREF = /^\/memory\/queue\?question=q-[0-9a-f]{32}$/
export function parseScheduleDraftHref(href: string): string | null {
  return SCHEDULE_DRAFT_HREF.exec(href)?.[1] ?? null
}
// A conversation reference. The id is the shape the engine mints: `chat-`
// plus eight lowercase hex characters (ciao/web/chat_service.py `_uuid8`).
// The address is exact: no extra path, no query, no fragment.
const CHAT_HREF = /^\/chat\/(chat-[0-9a-f]{8})$/
const SCHEDULE_HREF = /^\/schedules\/([A-Za-z0-9_-]{1,64})(?:(?:@|%40)([A-Za-z0-9_-]+))?$/
export function parseScheduleHref(href: string): string | null {
  const match = SCHEDULE_HREF.exec((href || '').trim())
  if (!match) return null
  if (match[2] && (!match[1]!.startsWith('system-') || match[2].length > 64)) return null
  return match[2] ? `${match[1]}@${match[2]}` : match[1]!
}
/** The task id an exact `/tasks/<id>` address names, or null for anything else. */
export function parseTaskHref(href: string): string | null {
  const match = TASK_HREF.exec((href || '').trim())
  return match ? match[1]! : null
}

/** The chat id an exact `/chat/<id>` address names, or null for anything else. */
export function parseChatHref(href: string): string | null {
  const match = CHAT_HREF.exec((href || '').trim())
  return match ? match[1]! : null
}

export function isAppRouteHref(href: string): boolean {
  const raw = (href || '').trim()
  return APP_ROUTE_HREFS.has(raw)
    || /^\/artifacts\/[A-Za-z0-9_-]+$/.test(raw)
    || parseTaskHref(raw) !== null
    || TASK_DELETE_REVIEW_HREF.test(raw)
    || /^\/settings\/workspace\?brainReview=[0-9a-f]{32}#settings-shared-brains$/.test(raw)
    || (raw.length <= 16384 && REPO_LINK_REVIEW_HREF.test(raw))
    || parseScheduleHref(raw) !== null
    || parseScheduleDraftHref(raw) !== null
    || parseChatHref(raw) !== null
    || QUEUE_QUESTION_HREF.test(raw)
}

/**
 * Whether a click is a plain primary-button click, with no modifier that asks
 * the browser for a new tab or window. Keyboard activation is a plain click too.
 */
export function isPlainLeftClick(event: MouseEvent): boolean {
  return !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
}

/**
 * Route a click on an in-app link without a page load.
 *
 * Returns true when the click was a recognised link and has been handled, so
 * a delegated handler can stop there. A modified click (new tab, new window)
 * is left to the browser, which opens the same address. `before` runs first
 * and can veto the navigation — a dialog that has to close out of the way
 * and may be refused by its own unsaved-changes confirm.
 *
 * A task link opens the board's task editor over the current view, with the URL
 * unchanged, so the chat stays put. On the board's own routes it navigates as
 * before, since the board already shows that task in its editor.
 */
export function handleAppLinkClick(event: MouseEvent, before?: () => Promise<boolean>): boolean {
  const target = event.target as HTMLElement | null
  const anchor = target?.closest('a[href]') as HTMLAnchorElement | null
  if (!anchor) return false
  const href = anchor.getAttribute('href') || ''
  if (!isAppRouteHref(href)) return false
  if (!isPlainLeftClick(event)) return false
  event.preventDefault()
  event.stopPropagation()
  void (async () => {
    if (before && !(await before())) return
    const { router } = await import('../router')
    const deleteReview = TASK_DELETE_REVIEW_HREF.exec(href.trim())
    const taskId = deleteReview?.[1] ?? parseTaskHref(href)
    const scheduleId = parseScheduleHref(href)
    const draftId = parseScheduleDraftHref(href)
    const name = router.currentRoute.value.name
    if (taskId && name !== 'tasks' && name !== 'task-detail') {
      const { useItemPeekStore } = await import('../stores/itemPeek')
      const peek = useItemPeekStore()
      if (deleteReview) {
        peek.openTask(taskId, { revision: deleteReview[2]!, workspace: deleteReview[3]! })
      } else {
        peek.openTask(taskId)
      }
      return
    }
    if (scheduleId && name !== 'schedules' && name !== 'schedule-detail') {
      const { useItemPeekStore } = await import('../stores/itemPeek')
      await useItemPeekStore().openSchedule(scheduleId)
      return
    }
    if (draftId && name !== 'schedules' && name !== 'schedule-detail' && name !== 'schedule-draft') {
      const { useItemPeekStore } = await import('../stores/itemPeek')
      await useItemPeekStore().openScheduleDraft(draftId)
      return
    }
    await router.push(href)
  })()
  return true
}
