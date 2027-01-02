// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { RouterView, createMemoryHistory, createRouter, type RouteRecordRaw } from 'vue-router'
import { defineComponent, h } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import QuickEntryView from './components/QuickEntryView.vue'
import { useProjectStore } from './stores/projects'
import { ONBOARDING_AUTO_OPENED_KEY, authGuard, onboardingEntryGuard, routes, settingsSectionGuard, widgetWorkspaceGuard } from './router'

const Stub = defineComponent({ render: () => null })

// The app routes with every lazy view swapped for a stub, so navigation
// resolves without importing the whole app.
function makeRouter() {
  const stubbed = routes.map((r) => ('component' in r && r.component ? { ...r, component: Stub } : r)) as RouteRecordRaw[]
  const router = createRouter({ history: createMemoryHistory(), routes: stubbed })
  router.beforeEach(settingsSectionGuard)
  return router
}

describe('router', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('redirects the renamed models tab to providers, keeping query and hash', async () => {
    const router = makeRouter()
    await router.push('/settings/models?x=1#chat-providers')
    const route = router.currentRoute.value
    expect(route.path).toBe('/settings/providers')
    expect(route.hash).toBe('#chat-providers')
    expect(route.query).toEqual({ x: '1' })
    expect(route.params.tab).toBe('providers')
    expect(route.name).toBe('settings-tab')
  })

  it.each(['devices', 'providers', 'advanced', 'workspace', 'extensions'])('leaves the %s tab on the generic tab route', async tab => {
    const router = makeRouter()
    await router.push(`/settings/${tab}`)
    expect(router.currentRoute.value.name).toBe('settings-tab')
    expect(router.currentRoute.value.params.tab).toBe(tab)
  })

  it.each([
    ['/settings?x=1#restart-host', '/settings/advanced', '#restart-host'],
    ['/settings?x=1#settings-ciaobot-folder', '/settings/advanced', '#settings-ciaobot-folder'],
    ['/settings/advanced?x=1#settings-workspace-health', '/settings/workspace', '#workspace-health'],
    ['/settings/advanced?x=1#settings-memory-backup', '/settings/workspace', '#settings-memory-backup'],
    ['/settings/appearance?x=1', '/settings', '#appearance'],
    ['/settings/access?x=1#other-devices', '/settings/devices', '#other-devices'],
    ['/settings/workspaces?x=1#new-workspace', '/settings/workspace', '#new-workspace'],
    ['/settings/workspaces?x=1', '/settings/workspace', '#settings-all-workspaces'],
    ['/settings/skills?x=1', '/settings/extensions', '#skills'],
    ['/settings/subagents?x=1', '/settings/extensions', '#subagents'],
    ['/settings/commands?x=1', '/settings/extensions', '#commands'],
    ['/settings/mcp?x=1', '/settings/extensions', '#mcp'],
  ])('redirects the retired page %s to its new page and section', async (from, path, hash) => {
    const router = makeRouter()
    await router.push(from)
    const route = router.currentRoute.value
    expect(route.path).toBe(path)
    expect(route.hash).toBe(hash)
    expect(route.query).toEqual({ x: '1' })
  })
  it('opens captured activity directly and from a legacy Queue bookmark', async () => {
    const router = makeRouter()
    await router.push('/memory/activity')
    expect(router.currentRoute.value.params.section).toBe('activity')
    await router.push('/memory/queue?section=managed&workspace=work#source')
    expect(router.currentRoute.value.fullPath).toBe('/memory/activity?workspace=work#source')
    for (const target of ['question', 'proposal']) {
      await router.push(`/memory/queue?section=managed&${target}=selected&workspace=work#target`)
      expect(router.currentRoute.value.fullPath).toBe(`/memory/queue?${target}=selected&workspace=work#target`)
    }
  })

  it('routes each memory section', async () => {
    const router = makeRouter()
    await router.push('/memory/queue')
    expect(router.currentRoute.value.name).toBe('memory')
    expect(router.currentRoute.value.params.section).toBe('queue')
    await router.push('/memory')
    expect(router.currentRoute.value.name).toBe('memory')
    expect(router.currentRoute.value.params.section ?? '').toBe('')
  })

  it.each(['/memory/unsure', '/memory/skills'])('redirects %s to Queue without losing a stale selection or fragment', async path => {
    const router = makeRouter()
    await router.push(`${path}?proposal=Workspace%2FProposals%2Fgone.md&x=1#top`)
    expect(router.currentRoute.value.path).toBe('/memory/queue')
    expect(router.currentRoute.value.query).toEqual({ proposal: 'Workspace/Proposals/gone.md', x: '1', section: path.endsWith('skills') ? 'skills' : 'unsure' })
    expect(router.currentRoute.value.hash).toBe('#top')
  })

  it('preserves the section when an old bookmark uses mixed case', async () => {
    const router = makeRouter()
    await router.push('/MEMORY/Skills?x=1#top')
    expect(router.currentRoute.value.path).toBe('/memory/queue')
    expect(router.currentRoute.value.query).toEqual({ x: '1', section: 'skills' })
    expect(router.currentRoute.value.hash).toBe('#top')
  })

  it('retains the canonical section, selection and fragment across sign-in', async () => {
    setActivePinia(createPinia())
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })))
    const router = makeRouter()
    router.beforeEach(authGuard)
    await router.push('/memory/skills?proposal=Workspace%2FProposals%2Fgone.md#top')
    expect(router.currentRoute.value.name).toBe('login')
    const returnTo = String(router.currentRoute.value.query.returnTo)
    expect(returnTo).toContain('/memory/queue?')
    expect(returnTo).toContain('section=skills')
    expect(returnTo).toContain('proposal=Workspace')
    expect(returnTo).toContain('#top')
    const { useAuthStore } = await import('./stores/auth')
    useAuthStore().authenticated = true
    await router.push(returnTo)
    expect(router.currentRoute.value.query.section).toBe('skills')
    expect(router.currentRoute.value.query.proposal).toBe('Workspace/Proposals/gone.md')
    expect(router.currentRoute.value.hash).toBe('#top')
  })

  it('routes released bookmarks to Queue but keeps exact review links read-only', async () => {
    const router = makeRouter()
    for (const bookmark of ['/proposals', '/memory/review?show=suggested']) {
      await router.push(`${bookmark}#top`)
      expect(router.currentRoute.value.path).toBe('/memory/queue')
      expect(router.currentRoute.value.query.section).toBe('skills')
      expect(router.currentRoute.value.hash).toBe('#top')
    }
    const exact = `/memory/review?workspace=work&show=suggested&proposal=prv_${'a'.repeat(64)}`
    await router.push(exact)
    expect(router.currentRoute.value.fullPath).toBe(exact)
    expect(router.currentRoute.value.params.section).toBe('review')
  })

  it('has no address for the removed review sections', async () => {
    const router = makeRouter()
    for (const gone of ['/memory/retired', '/memory/history']) {
      await router.push(gone)
      expect(router.currentRoute.value.name).not.toBe('memory')
    }
  })

  it('canonicalizes an old Care proposal link and preserves its workspace, query and fragment', async () => {
    const router = makeRouter()
    await router.push('/memory/care?proposal=Workspace%2FProposals%2Ftrim.md&workspace=work&section=unsure&source=care#top')
    expect(router.currentRoute.value.path).toBe('/memory/queue')
    expect(router.currentRoute.value.query).toEqual({
      proposal: 'Workspace/Proposals/trim.md', workspace: 'work', section: 'skills', source: 'care',
    })
    expect(router.currentRoute.value.hash).toBe('#top')
    await router.push('/memory/care?proposal=..%2Foutside.md')
    expect(router.currentRoute.value.params.section).toBe('care')
  })

  it('addresses one task on the board', async () => {
    const router = makeRouter()
    await router.push('/tasks/0123456789abcdef0123456789abcdef')
    expect(router.currentRoute.value.name).toBe('task-detail')
    expect(router.currentRoute.value.params.taskId).toBe('0123456789abcdef0123456789abcdef')
    await router.push('/tasks')
    expect(router.currentRoute.value.name).toBe('tasks')
  })

  it('serves the quick entry page outside the signed-in shell', async () => {
    const router = makeRouter()
    await router.push('/quick')
    expect(router.currentRoute.value.name).toBe('quick')
    expect(router.currentRoute.value.path).toBe('/quick')
    expect(router.currentRoute.value.meta.requiresAuth).toBeUndefined()
  })

  describe('an unauthenticated /quick load', () => {
    // The app routes with the real quick page and the app's sign-in guards.
    async function loadQuick() {
      setActivePinia(createPinia())
      const urls: string[] = []
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        urls.push(String(url))
        return new Response('{}', { status: String(url) === '/api/auth/check' ? 401 : 200 })
      }))
      const withQuick = routes.map((r) => ('component' in r && r.component
        ? { ...r, component: r.name === 'quick' ? QuickEntryView : Stub }
        : r)) as RouteRecordRaw[]
      const router = createRouter({ history: createMemoryHistory(), routes: withQuick })
      router.beforeEach(authGuard)
      router.beforeEach(onboardingEntryGuard)
      const wrapper = mount(defineComponent({ render: () => h(RouterView) }), { global: { plugins: [router] } })
      await router.push('/quick')
      await flushPromises()
      return { router, wrapper, apiUrls: () => urls.filter(url => url.startsWith('/api/')) }
    }

    afterEach(() => { delete (globalThis as { webkit?: unknown }).webkit })

    it('in the panel stays put, mounts no composer and reads only the session', async () => {
      const posted: unknown[] = []
      Object.assign(globalThis, { webkit: { messageHandlers: { ciaobotQuickPanel: { postMessage: (m: unknown) => posted.push(m) } } } })
      const { router, wrapper, apiUrls } = await loadQuick()
      expect(router.currentRoute.value.name).toBe('quick')
      expect(wrapper.findComponent({ name: 'HomeIntake' }).exists()).toBe(false)
      expect(apiUrls()).toEqual(['/api/auth/check'])
      expect(posted).toContainEqual({ type: 'needsSignIn' })
      wrapper.unmount()
    })

    it('in a browser goes to sign-in and returns to /quick', async () => {
      const { router, wrapper, apiUrls } = await loadQuick()
      expect(router.currentRoute.value.name).toBe('login')
      expect(router.currentRoute.value.query.returnTo).toBe('/quick')
      expect(apiUrls()).toEqual(['/api/auth/check'])
      wrapper.unmount()
    })
  })

  it('sends an unknown address to Home rather than a blank page', async () => {
    const router = makeRouter()
    await router.push('/usage')
    expect(router.currentRoute.value.path).toBe('/')
    expect(router.currentRoute.value.name).toBe('chat')
    await router.push('/settings/advanced/nope?x=1')
    expect(router.currentRoute.value.path).toBe('/')
  })

  it('routes the usage page', async () => {
    const router = makeRouter()
    await router.push('/stats')
    expect(router.currentRoute.value.name).toBe('stats')
  })

  it('routes the three Automations pages and keeps every automation address', async () => {
    const router = makeRouter()
    await router.push('/schedules')
    expect(router.currentRoute.value.name).toBe('schedules')
    await router.push('/automations/loops')
    expect(router.currentRoute.value.name).toBe('automations-loops')
    await router.push('/automations/webhooks')
    expect(router.currentRoute.value.name).toBe('automations-webhooks')
    await router.push('/automations')
    expect(router.currentRoute.value.path).toBe('/schedules')
    // An automation literally named like a page is still an automation.
    for (const id of ['sched-1a2b3c4d', 'loops', 'webhooks']) {
      await router.push(`/schedules/${id}`)
      expect(router.currentRoute.value.name).toBe('schedule-detail')
      expect(router.currentRoute.value.params.scheduleId).toBe(id)
    }
  })

  it('notifications_path_is_not_a_route', () => {
    expect(routes.find((r) => r.path === '/notifications')).toBeUndefined()
  })

  describe('first landing in the setup journey', () => {
    function receiptFetch(status: string | null, ok = true) {
      return vi.fn(async (url: string) => {
        if (url === '/api/auth/check') return new Response('{}', { status: 200 })
        if (url === '/api/onboarding') {
          if (!ok) return new Response('{}', { status: 503 })
          return new Response(JSON.stringify({ schema: 1, revision: 0, installation: { status, step: 'location' }, workspaces: {} }), { status: 200 })
        }
        return new Response('{}', { status: 404 })
      })
    }

    async function land(path = '/') {
      setActivePinia(createPinia())
      const router = makeRouter()
      router.beforeEach(authGuard)
      router.beforeEach(onboardingEntryGuard)
      await router.push(path)
      return router
    }

    afterEach(() => window.localStorage.clear())

    it('opens the journey on the first Home landing while the installation is in progress, once', async () => {
      vi.stubGlobal('fetch', receiptFetch('in_progress'))
      const router = await land()
      expect(router.currentRoute.value.name).toBe('onboarding')
      expect(window.localStorage.getItem(ONBOARDING_AUTO_OPENED_KEY)).toBe('1')
      // Leave setup returns Home within the app, and a later page load does not
      // send the person back: the journey stays skippable.
      await router.replace('/')
      expect(router.currentRoute.value.name).toBe('chat')
      const again = await land()
      expect(again.currentRoute.value.name).toBe('chat')
    })

    it.each(['completed', 'legacy_exempt'])('leaves a %s installation on Home', async status => {
      vi.stubGlobal('fetch', receiptFetch(status))
      const router = await land()
      expect(router.currentRoute.value.name).toBe('chat')
      expect(window.localStorage.getItem(ONBOARDING_AUTO_OPENED_KEY)).toBeNull()
    })

    it('goes Home when the receipt cannot be read', async () => {
      vi.stubGlobal('fetch', receiptFetch('in_progress', false))
      const router = await land()
      expect(router.currentRoute.value.name).toBe('chat')
    })

    it('does not redirect a deep link or a Home link with a query', async () => {
      vi.stubGlobal('fetch', receiptFetch('in_progress'))
      expect((await land('/chat/abc')).currentRoute.value.name).toBe('chat-detail')
      expect((await land('/?shared=x')).currentRoute.value.name).toBe('chat')
    })

    it('leaves another device on Home', async () => {
      vi.stubGlobal('fetch', receiptFetch('in_progress'))
      vi.stubGlobal('location', { ...window.location, hostname: 'ciao.example.ts.net' })
      const router = await land()
      expect(router.currentRoute.value.name).toBe('chat')
    })

    it('sends the Mac app into the journey', async () => {
      vi.stubGlobal('fetch', receiptFetch('in_progress'))
      vi.stubGlobal('location', { ...window.location, hostname: 'ciao.example.ts.net' })
      vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
      const router = await land()
      expect(router.currentRoute.value.name).toBe('onboarding')
    })
  })
})

describe('usage widget links', () => {
  function setup(switched = true) {
    setActivePinia(createPinia())
    const store = useProjectStore()
    vi.spyOn(store, 'fetchAll').mockImplementation(async () => {
      store.workspaces = [{ name: 'Home & Work' }] as typeof store.workspaces
      store.workspaceRegistryStatus = 'ready'
    })
    const change = vi.spyOn(store, 'switchWorkspace').mockResolvedValue(switched)
    const router = makeRouter()
    router.beforeEach(widgetWorkspaceGuard)
    return { router, change }
  }

  it.each([
    ['/widget/usage', '/stats?range=today'],
    ['/widget/usage/settings', '/settings#home-usage'],
  ])('opens %s in its workspace', async (path, destination) => {
    const { router, change } = setup()
    await router.push(`${path}?workspace=Home%20%26%20Work`)
    expect(change).toHaveBeenCalledWith('Home & Work', { transition: false })
    expect(router.currentRoute.value.fullPath).toBe(destination)
  })

  it.each(['/widget/usage', '/widget/usage/settings'].flatMap(path =>
    ['', '?workspace=', '?workspace=Gone', '?workspace=Home&workspace=Work'].map(query => path + query)))('never opens another workspace for %s', async path => {
    const { router, change } = setup()
    await router.push(path)
    expect(change).not.toHaveBeenCalled()
    expect(router.currentRoute.value.name).toBe('widget-workspace-unavailable')
  })

  it('stays put when switching is refused', async () => {
    const { router } = setup(false)
    await router.push('/tasks')
    await router.push('/widget/usage?workspace=Home%20%26%20Work')
    expect(router.currentRoute.value.fullPath).toBe('/tasks')
  })
})
