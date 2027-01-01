import { START_LOCATION, createRouter, createWebHistory, type NavigationGuard, type RouteRecordRaw } from 'vue-router'
import { isProposalPath } from './lib/careReport'
import { isHostOrigin } from './lib/hostOrigin'
import { isDesktopClient } from './lib/pwaPlatform'

export const routes: RouteRecordRaw[] = [
  {
    path: '/memory/queue',
    redirect: to => {
      const { section, ...query } = to.query
      // Old captured-activity bookmarks may also carry a specific review target.
      const activity = section === 'managed' && query.proposal === undefined && query.question === undefined
      return {
        name: 'memory', params: { section: activity ? 'activity' : 'queue' },
        query: section === 'managed' ? query : to.query, hash: to.hash,
      }
    },
  },
  {
    path: '/proposals',
    redirect: to => ({ path: '/memory/queue', query: { ...to.query, section: 'skills' }, hash: to.hash }),
  },
  {
    path: '/memory/review',
    redirect: to => to.query.proposal === undefined
      ? { path: '/memory/queue', query: { ...to.query, section: 'skills' }, hash: to.hash }
      : { name: 'memory', params: { section: 'review' }, query: to.query, hash: to.hash },
  },
  {
    path: '/memory/care',
    redirect: to => typeof to.query.proposal === 'string' && isProposalPath(to.query.proposal)
      ? { path: '/memory/queue', query: { ...to.query, section: 'skills' }, hash: to.hash }
      : { name: 'memory', params: { section: 'care' }, query: to.query, hash: to.hash },
  },
  {
    path: '/memory/:legacy(unsure|skills)',
    redirect: to => ({ path: '/memory/queue', query: { ...to.query, section: to.query.section ?? String(to.params.legacy).toLowerCase() }, hash: to.hash }),
  },
  {
    path: '/onboarding',
    name: 'onboarding',
    component: () => import('./components/onboarding/OnboardingView.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/login',
    name: 'login',
    component: () => import('./components/LoginRoute.vue'),
  },
  {
    path: '/',
    name: 'chat',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/chat/:chatId?',
    name: 'chat-detail',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/project/:projectId',
    name: 'project',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    // The Automations destination: Schedules keeps /schedules (and an open
    // automation /schedules/:scheduleId); Loops and Webhooks are their own
    // pages under /automations/, where no schedule id can collide with them
    // (lib/automationsNav.ts). Bare /automations lands on Schedules.
    path: '/automations',
    redirect: '/schedules',
  },
  {
    path: '/automations/loops',
    name: 'automations-loops',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/automations/webhooks',
    name: 'automations-webhooks',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/schedules',
    name: 'schedules',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    // One route per memory section, listed in the sidebar like Settings'
    // tabs. Bare /memory lands on the last section visited (MemoryMapView).
    path: '/memory/:section(map|categories|queue|activity|changes|care|review)?',
    name: 'memory',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    // The workspace task board. Its pane is a `viewMode` branch in
    // ChatLayout like every other destination; this record only names the
    // address and the auth gate.
    path: '/widget/tasks/new',
    redirect: to => typeof to.query.workspace === 'string' && to.query.workspace
      ? { name: 'tasks', query: { workspace: to.query.workspace, compose: '1' } }
      : { name: 'widget-workspace-unavailable' },
  },
  {
    path: '/widget/tasks/:taskId([0-9a-f]{32})?',
    redirect: to => typeof to.query.workspace === 'string' && to.query.workspace
      ? { name: to.params.taskId ? 'task-detail' : 'tasks', params: to.params.taskId ? { taskId: to.params.taskId } : {}, query: to.query }
      : { name: 'widget-workspace-unavailable' },
  },
  {
    path: '/widget/usage',
    redirect: to => typeof to.query.workspace === 'string' && to.query.workspace
      ? { name: 'stats', query: { workspace: to.query.workspace, range: 'today' } }
      : { name: 'widget-workspace-unavailable' },
  },
  {
    path: '/widget/usage/settings',
    redirect: to => typeof to.query.workspace === 'string' && to.query.workspace
      ? { name: 'settings', query: { workspace: to.query.workspace }, hash: '#home-usage' }
      : { name: 'widget-workspace-unavailable' },
  },
  {
    path: '/widget/workspace-unavailable',
    name: 'widget-workspace-unavailable',
    component: () => import('./components/WidgetWorkspaceUnavailable.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/tasks',
    name: 'tasks',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/artifacts/:artifactId?',
    name: 'artifacts',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    // The Usage page: a read-only look back; reached from the sidebar's Usage entry and Home's At a glance.
    path: '/stats',
    name: 'stats',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    // One task, open in the board's detail dialog: the address an agent links
    // to (lib/appLinks.ts) and the one the dialog keeps while it is open.
    path: '/tasks/:taskId',
    name: 'task-detail',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/automations/drafts/:draftId([0-9a-f]{32})',
    name: 'schedule-draft',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/schedules/:scheduleId',
    name: 'schedule-detail',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/settings',
    name: 'settings',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    // The Models & providers tab was renamed Providers. Old links and bookmarks keep working.
    path: '/settings/models',
    redirect: to => ({ path: '/settings/providers', query: to.query, hash: to.hash }),
  },
  {
    // Preserve bookmarks to the original per-section pages.
    path: '/settings/appearance',
    redirect: to => ({ path: '/settings', query: to.query, hash: '#appearance' }),
  },
  {
    path: '/settings/access',
    redirect: to => ({ path: '/settings/devices', query: to.query, hash: to.hash }),
  },
  {
    path: '/settings/workspaces',
    redirect: to => ({ path: '/settings/workspace', query: to.query, hash: to.hash || '#settings-all-workspaces' }),
  },
  {
    path: '/settings/:section(skills|subagents|commands|mcp)',
    redirect: to => ({ path: '/settings/extensions', query: to.query, hash: `#${String(to.params.section)}` }),
  },
  {
    path: '/settings/keyboard',
    redirect: to => ({ path: '/settings', query: to.query, hash: '#settings-keyboard-shortcuts' }),
  },
  {
    path: '/settings/:tab',
    name: 'settings-tab',
    component: () => import('./components/ChatLayout.vue'),
    meta: { requiresAuth: true },
  },
  {
    // Ciaobot for Mac's New Chat panel. No requiresAuth: the page checks the
    // session itself and never shows a login form inside the panel.
    path: '/quick',
    name: 'quick',
    component: () => import('./components/QuickEntryView.vue'),
  },
  {
    // An address no view owns (an old link, a typo such as /usage) lands on
    // Home instead of rendering an empty shell.
    path: '/:pathMatch(.*)*',
    redirect: '/',
  },
]

export const router = createRouter({
  history: createWebHistory(),
  routes,
})

export const authGuard: NavigationGuard = async (to) => {
  if (to.meta.requiresAuth) {
    const { useAuthStore } = await import('./stores/auth')
    const auth = useAuthStore()
    if (!auth.authenticated) {
      await auth.check()
    }
    if (!auth.authenticated) {
      return { name: 'login', query: { ...to.query, returnTo: to.fullPath } }
    }
  }
}
/** Set once this browser has been sent into the setup journey automatically. */
export const ONBOARDING_AUTO_OPENED_KEY = 'ciao-onboarding-auto-opened'

/**
 * A fresh installation lands in the guided setup instead of Home. Only the
 * first page load on Home (the post-login and post-setup landing), only on the
 * computer running Ciaobot or in Ciaobot for Mac, and only once per browser: the
 * marker is written before the redirect, so Leave setup returns to Home for
 * good and Home's Resume setup card stays the way back. A completed or
 * legacy-exempt receipt, an unreadable one or unavailable storage all go Home.
 */
export const onboardingEntryGuard: NavigationGuard = async (to, from) => {
  if (to.name !== 'chat' || from !== START_LOCATION) return
  if (Object.keys(to.query).length || to.hash) return
  if (!isHostOrigin() && !isDesktopClient()) return
  try {
    if (window.localStorage.getItem(ONBOARDING_AUTO_OPENED_KEY)) return
  } catch {
    return
  }
  const { useAuthStore } = await import('./stores/auth')
  if (!useAuthStore().authenticated) return
  let status: unknown
  try {
    // Raw fetch: a 401 here must not trigger api.ts's /login redirect.
    const res = await fetch('/api/onboarding', { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' })
    if (!res.ok) return
    status = ((await res.json()) as { installation?: { status?: unknown } } | null)?.installation?.status
  } catch {
    return
  }
  if (status !== 'in_progress') return
  try {
    window.localStorage.setItem(ONBOARDING_AUTO_OPENED_KEY, '1')
  } catch {
    return
  }
  return { name: 'onboarding', replace: true }
}
const movedSettingsSections: Record<string, [string, string]> = {
  '/settings#restart-host': ['/settings/advanced', '#restart-host'],
  '/settings#settings-ciaobot-folder': ['/settings/advanced', '#settings-ciaobot-folder'],
  '/settings/advanced#settings-workspace-health': ['/settings/workspace', '#workspace-health'],
  '/settings/advanced#settings-memory-backup': ['/settings/workspace', '#settings-memory-backup'],
}
export const settingsSectionGuard: NavigationGuard = to => {
  const destination = movedSettingsSections[to.path + to.hash]
  if (destination) return { path: destination[0], hash: destination[1], query: to.query }
}
router.beforeEach(settingsSectionGuard)
router.beforeEach(authGuard)
router.beforeEach(onboardingEntryGuard)
const workspaceRoutes: unknown[] = ['tasks', 'task-detail', 'stats', 'settings']
// Widget links carry the workspace they came from. Never open a same-ID task or
// another workspace's usage if switching is refused or the workspace is gone.
export const widgetWorkspaceGuard: NavigationGuard = async to => {
  if (!workspaceRoutes.includes(to.name) || to.query.workspace === undefined) return
  const workspace = to.query.workspace
  if (typeof workspace !== 'string' || !workspace) return { name: 'widget-workspace-unavailable' }
  const { useProjectStore } = await import('./stores/projects')
  const store = useProjectStore()
  try {
    if (store.bootstrapped) await store.fetchWorkspaces()
    else await store.fetchAll()
  } catch {
    return { name: 'widget-workspace-unavailable' }
  }
  if (store.workspaceRegistryStatus !== 'ready' || !store.workspaces.some(option => option.name === workspace)) {
    return { name: 'widget-workspace-unavailable' }
  }
  if (!await store.switchWorkspace(workspace, { transition: false })) return false
  const { workspace: _scope, ...query } = to.query
  return { name: to.name!, params: to.params, query, hash: to.hash, replace: true }
}
router.beforeEach(widgetWorkspaceGuard)
