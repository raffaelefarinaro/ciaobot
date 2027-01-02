// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { api } from '../../lib/api'
import { formatRelative } from '../../lib/relativeTime'
import type { Artifact } from '../../lib/artifacts'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import { pendingConfirm } from '../../lib/confirm'
import { pendingPrompt } from '../../lib/prompt'
import { useProjectStore } from '../../stores/projects'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import { useArtifactIndexes } from '../../composables/useArtifactIndex'
import { useFileViewerStore } from '../../stores/fileViewer'
import ArtifactView from '../ArtifactView.vue'
import HomePins from '../HomePins.vue'
import HomeArtifactPicker from '../HomeArtifactPicker.vue'
import ArtifactGallery from '../ArtifactGallery.vue'
import SwipeRow from '../SwipeRow.vue'
import CreateArtifact from '../CreateArtifact.vue'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
  withKeepalive: (run: () => unknown) => run(),
}))
enableAutoUnmount(afterEach)
const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: '/:rest(.*)*', component: { template: '<div />' } }],
})
const global = { plugins: [router], stubs: { PaneHeader: true } }
const item: Artifact = {
  id: 'weekly', title: 'Weekly budget', revision: 'abc', updated_at: '2026-10-20T08:00:00Z',
  folder: 'vault/Artifacts/weekly', files: ['index.html', 'data.json'], saved: true,
  summary: 'Added totals', project_id: '', chat_id: '', origin_chat_id: 'source',
  archived: false, schedules: [],
}
const workspace = 'personal'
const url = '/api/artifacts/weekly?workspace=personal'
const schedule = { id: 'job', name: 'Daily', enabled: false, last_checked: item.updated_at, last_chat_id: 'run', status: 'failed' }
const project: ProjectInfo = { project_id: 'one', workspace, name: 'Budget', context: '', created_at: '', order: 0, vault_folder: '' }

beforeEach(async () => {
  vi.resetAllMocks()
  localStorage.removeItem('ciao.home.personal.expanded')
  localStorage.removeItem('ciao.home.personal.pins')
  setActivePinia(createPinia())
  useProjectStore().bootstrapped = true
  await router.push('/artifacts/weekly')
})
const path = '/install/vault/Artifacts/active/weekly/index.html'
async function detail(overrides: Partial<Artifact> = {}, manage = false, mobile = false) {
  vi.mocked(api.get).mockResolvedValue({ ...item, ...overrides })
  const wrapper = mount(ArtifactView, {
    props: { workspace, artifactId: item.id, manage, mobile }, global,
  })
  await flushPromises()
  return wrapper
}
function discussion(pin = path) {
  const store = useProjectStore()
  store.projects = [project]
  store.chats = [{ chat_id: 'side', project_id: 'one', archived: false } as ChatInfo]
  store.applyChatPinState('side', { path: pin, revision: 7, dismissed_paths: [] })
  vi.mocked(api.post).mockResolvedValue({ chat_id: 'side', path })
  return store
}
async function click(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll('button').find(b => b.text() === text)
  expect(button, text).toBeDefined()
  await button!.trigger('click')
  await flushPromises()
}
async function confirm(answer: boolean) {
  expect(pendingConfirm.value).toBeTruthy()
  pendingConfirm.value!.resolve(answer)
  await flushPromises()
}
async function settle(undo: boolean) {
  const store = useProjectStore()
  const toast = store.toasts.find(t => t.undo)!
  expect(toast.undo?.duration).toBe(5000)
  if (undo) toast.onAction!()
  store.dismissToast(toast.id)
  await flushPromises()
}

describe('Artifact library', () => {
  it('creates from the library with the current project filter after the skeleton clears', async () => {
    await router.push('/artifacts?project_id=one')
    useProjectStore().projects = [project]
    vi.mocked(api.get).mockResolvedValue({ artifacts: [] })
    vi.mocked(api.post).mockResolvedValue(item)
    const wrapper = mount(ArtifactView, { props: { workspace, artifactId: '' }, global })
    await flushPromises()
    await click(wrapper, 'New artifact')
    pendingPrompt.value!.resolve(item.title)
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/artifacts', { workspace, project_id: 'one', title: item.title })
    expect(router.currentRoute.value.path).toBe('/artifacts/weekly')
  })
  it('reserves flat rows before bootstrap and through the read', async () => {
    const projects = useProjectStore()
    projects.bootstrapped = false
    let finish!: (result: unknown) => void
    vi.mocked(api.get).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const wrapper = mount(ArtifactView, { props: { workspace, artifactId: '', manage: false, mobile: false }, global })
    expect(api.get).not.toHaveBeenCalled()
    expect(wrapper.get('[role=status]').attributes('aria-label')).toBe('Loading artifacts')
    projects.bootstrapped = true
    await flushPromises()
    expect(wrapper.findAll('[role=status]')).toHaveLength(1)
    const shapes = wrapper.get('.skeleton-shapes[aria-hidden=true]')
    expect(shapes.find('.rows .entry').exists()).toBe(true)
    expect(shapes.find('.sk-block').exists()).toBe(false)
    expect(shapes.find('iframe, a, button').exists()).toBe(false)
    expect(wrapper.find('.hint').exists()).toBe(false)
    finish({ artifacts: [item] })
    await flushPromises()
    expect(wrapper.find('.skeleton').exists()).toBe(false)
    expect(wrapper.text()).toContain(item.title)
    expect(wrapper.get('.list-row').attributes('href')).toBe('/artifacts/weekly')
    expect(wrapper.find('iframe').exists()).toBe(false)
    vi.mocked(api.get).mockReturnValueOnce(new Promise(() => {}))
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.find('.skeleton').exists()).toBe(false)
    expect(wrapper.text()).toContain(item.title)
  })

  it('replaces the first-load shape with an error and restores it only during retry', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(new Promise(() => {}))
    const wrapper = mount(ArtifactView, { props: { workspace, artifactId: '', manage: false, mobile: false }, global })
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('offline')
    expect(wrapper.find('.skeleton').exists()).toBe(false)
    await click(wrapper, 'Retry')
    expect(wrapper.find('.skeleton').exists()).toBe(true)
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
  })

  it('reserves the detail heading and tools, then revision rows inside Activity', async () => {
    vi.mocked(api.get).mockReturnValueOnce(new Promise(() => {}))
    const wrapper = await detail()
    expect(wrapper.get('.detail .actions').findAll('.sk-btn')).toHaveLength(4)
    wrapper.unmount()
    const loaded = await detail()
    await click(loaded, 'Manage')
    vi.mocked(api.get).mockReturnValueOnce(new Promise(() => {}))
    await click(loaded, 'Activity')
    expect(loaded.get('.drawer [role=status]').attributes('aria-label')).toBe('Loading history')
    expect(loaded.findAll('.drawer .rows .entry')).toHaveLength(3)
  })

  it('keeps one action while loading and reuses empty results across Home visits', async () => {
    const tasks = useTaskSignalsStore()
    tasks.loadedWorkspace = 'work'
    let finish!: (result: unknown) => void
    vi.mocked(api.get).mockResolvedValueOnce({ artifacts: [] })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const wrapper = mount(HomePins, { props: { workspace }, global })
    expect(wrapper.find('.home-pins h2, .sk-block').exists()).toBe(false)
    expect(wrapper.get('[aria-haspopup=dialog]').text()).toContain('Pin something')
    await flushPromises()
    expect(wrapper.get('[role=status]').attributes('aria-label')).toBe('Loading tasks')
    expect(wrapper.find('.home-pins h2, .sk-block').exists()).toBe(false)
    tasks.loadedWorkspace = workspace
    await flushPromises()
    wrapper.unmount()
    const returned = mount(HomePins, { props: { workspace }, global })
    expect(returned.find('[role=status]').exists()).toBe(false)
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(1)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    window.dispatchEvent(new Event('focus'))
    clock.mockRestore()
    expect(returned.get('[aria-haspopup=dialog]').text()).toContain('Pin something')
    finish({ artifacts: [item] })
    await flushPromises()
    expect(returned.text()).toContain(item.title)
    expect(returned.get('h2').text()).toBe('Pinned')
  })

  it('shares pending reads, isolates workspaces and retains pins through a refresh failure', async () => {
    const indexes = useArtifactIndexes()
    const personal = indexes.forWorkspace(workspace)
    const other = indexes.forWorkspace('work')
    vi.mocked(api.get).mockResolvedValueOnce({ artifacts: [item] })
      .mockResolvedValueOnce({ artifacts: [] }).mockRejectedValueOnce(new Error('offline'))
    await Promise.all([personal.load(true), personal.load(true), other.load(true)])
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(other.items.value).toEqual([])
    await personal.load()
    expect(personal.loadError.value).toContain('offline')
    expect(personal.items.value).toEqual([item])
  })

  it('reconciles a late pin response after a detail deletion without restoring the deleted pin', async () => {
    const index = useArtifactIndexes().forWorkspace(workspace)
    vi.mocked(api.get).mockResolvedValueOnce({ artifacts: [item] }).mockResolvedValueOnce({ artifacts: [] })
    await index.load()
    vi.mocked(api.patch).mockResolvedValueOnce({ ...item, saved: false })
    const toggle = index.toggle(item)
    index.update(item.id)
    await toggle
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(index.items.value).toEqual([])
  })

  it('retries a failed artifact read without caching the failure', async () => {
    useTaskSignalsStore().loadedWorkspace = workspace
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce({ artifacts: [] })
    const wrapper = mount(HomePins, { props: { workspace }, global })
    await flushPromises()
    expect(wrapper.text()).toContain('Pin something')
    await wrapper.get('[role=alert] button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('refreshes the Home list tooltip and keeps failures visible on return', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ artifacts: [item] })
      .mockResolvedValue({ artifacts: [{ ...item, summary: 'Previous figures', schedules: [schedule] }] })
    const wrapper = mount(HomePins, { props: { workspace, wide: true }, global })
    await flushPromises()
    expect(wrapper.get('.open').attributes('title')).toBe('Added totals')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    window.dispatchEvent(new Event('focus'))
    clock.mockRestore()
    await flushPromises()
    expect(wrapper.text()).toContain('Last update failed')
    expect(wrapper.get('.open').attributes('title')).toBe('Previous figures')
  })

  it('filters by project link and offers shared artifact search', async () => {
    useProjectStore().projects = [project]
    await router.push('/artifacts?project_id=one')
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...item, project_id: 'one', schedules: [schedule] }, { ...item, id: 'other', title: 'Other' }] })
    const wrapper = mount(ArtifactView, { props: { workspace, artifactId: '' }, global })
    await flushPromises()
    expect(wrapper.findAll('.entry')).toHaveLength(1)
    expect(wrapper.get('[aria-label="Search artifacts"]').element.tagName).toBe('BUTTON')
    expect(wrapper.get('.list-row-sub').text()).toBe('Budget · Added totals')
    expect(wrapper.get('.failed').text()).toContain('Last update failed')
    expect(wrapper.findAll('.entry a')).toHaveLength(1)
    const stamp = wrapper.get('.list-row-end time')
    expect(stamp.attributes('datetime')).toBe(item.updated_at)
    expect(stamp.attributes('aria-label')).toMatch(/Last updated .*2026/)
    expect(stamp.text()).toBe(formatRelative(item.updated_at))
    await router.replace('/artifacts?project_id=missing')
    await flushPromises()
    expect(wrapper.text()).toContain('No matching artifacts')
    await click(wrapper, 'Clear filters')
    expect(wrapper.findAll('.entry')).toHaveLength(2)
  })

  it('offers Add even with no active artifacts', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ artifacts: [{ ...item, archived: true, saved: false }] })
      .mockResolvedValue({ artifacts: [{ ...item, saved: false }] })
    const wrapper = mount(HomePins, { props: { workspace, wide: true }, global })
    expect(wrapper.find('[role=status]').exists()).toBe(true)
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('offline')
    await click(wrapper, 'Retry')
    expect(wrapper.find('article').exists()).toBe(false)
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.get('[aria-haspopup=dialog]').text()).toContain('Pin something')
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Create an artifact')
  })

  it('keeps loaded picker sources usable and scopes loading, errors and empty states by filter', async () => {
    const wrapper = mount(HomeArtifactPicker, { props: {
      items: [
        { kind: 'Chat', key: 'chat:a', title: 'Chat title', meta: '', path: '', detail: '' },
        { kind: 'Task', key: 'task:b', title: 'Task title', meta: '', path: '', detail: '' },
      ],
      busy: false, artifactsLoading: true,
    } })
    for (const result of wrapper.findAll('button[aria-disabled]')) {
      expect(result.attributes('aria-disabled')).toBe('false')
      await result.trigger('click')
    }
    expect(wrapper.emitted('save')).toHaveLength(2)
    await wrapper.setProps({ items: [], tasksLoading: true })
    await click(wrapper, 'Task')
    expect(wrapper.get('[role=status]').text()).toBe('Loading tasks')
    expect(wrapper.text()).not.toContain('No matching items.')
    await wrapper.setProps({ tasksLoading: false, taskError: true })
    expect(wrapper.get('[role=alert]').text()).toContain('Could not load tasks.')
    expect(wrapper.text()).not.toContain('No matching items.')
    await click(wrapper, 'Retry')
    expect(wrapper.emitted('retry-tasks')).toHaveLength(1)
    await click(wrapper, 'Chat')
    expect(wrapper.text()).toContain('No matching items.')
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
    await click(wrapper, 'Artifact')
    expect(wrapper.get('[role=status]').text()).toBe('Loading artifacts…')
    await wrapper.setProps({ artifactsLoading: false, artifactError: true })
    expect(wrapper.get('[role=alert]').text()).toContain('Could not load artifacts.')
    expect(wrapper.text()).not.toContain('No matching items.')
  })

  it('keeps a mixed order across missing reads without resolving another workspace’s ids', async () => {
    const store = useProjectStore()
    store.activeWorkspace = workspace
    store.projects = [project, { ...project, project_id: 'two', workspace: 'work' }]
    store.chats = [
      { chat_id: 'one', project_id: 'one', title: 'Budget chat', created_at: item.updated_at, archived: false },
      { chat_id: 'two', project_id: 'two', title: 'Foreign chat', created_at: item.updated_at, archived: false },
    ] as ChatInfo[]
    const tasks = useTaskSignalsStore()
    tasks.loadedWorkspace = 'work'
    tasks.tasks = [{ id: 'shared', title: 'Foreign task' }] as typeof tasks.tasks
    const key = 'ciao.home.personal.pins'
    localStorage.setItem(key, JSON.stringify(['task:shared', 'chat:one', 'chat:two']))
    vi.mocked(api.get).mockResolvedValue({ artifacts: [item] })
    const wrapper = mount(HomePins, { props: { workspace, wide: true }, global })
    await flushPromises()
    const titles = () => wrapper.findAll('article strong').map(el => el.text())
    expect(titles()).toEqual(['Budget chat', 'Weekly budget'])
    await vi.dynamicImportSettled()
    await wrapper.get('.dots').trigger('click')
    await flushPromises()
    const actions = document.querySelectorAll<HTMLElement>('.pin-menu [role="menuitem"]')
    expect([...actions].map(el => el.textContent)).toEqual(['Move down', 'Remove from Home'])
    actions[0].click()
    await flushPromises()
    expect(titles()).toEqual(['Weekly budget', 'Budget chat'])
    expect(JSON.parse(localStorage.getItem(key)!)).toContain('task:shared')
    tasks.tasks = [{ id: 'shared', title: 'Personal task' }] as typeof tasks.tasks
    tasks.loadedWorkspace = workspace
    await flushPromises()
    expect(titles()).toEqual(['Personal task', 'Weekly budget', 'Budget chat'])
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('omits completed tasks from Home pins and the Add picker without forgetting their keys', async () => {
    const store = useProjectStore()
    store.activeWorkspace = workspace
    const tasks = useTaskSignalsStore()
    tasks.loadedWorkspace = workspace
    tasks.tasks = [
      { id: 'active-pinned', title: 'Active pinned task', status: 'in_progress', due: '', attempt_summary: '', attempt_detail: '' },
      { id: 'active-open', title: 'Active open task', status: 'backlog', due: '', attempt_summary: '', attempt_detail: '' },
      { id: 'done-pinned', title: 'Finished pinned task', status: 'done', due: '', attempt_summary: '', attempt_detail: '' },
      { id: 'done-open', title: 'Finished open task', status: 'done', due: '', attempt_summary: '', attempt_detail: '' },
    ] as typeof tasks.tasks
    const key = 'ciao.home.personal.pins'
    localStorage.setItem(key, JSON.stringify(['task:active-pinned', 'task:done-pinned']))
    vi.mocked(api.get).mockResolvedValue({ artifacts: [] })
    const dialog = HTMLDialogElement.prototype as unknown as { showModal?: () => void; close?: () => void }
    const originalShow = dialog.showModal
    const originalClose = dialog.close
    dialog.showModal = () => {}
    dialog.close = () => {}
    try {
      const wrapper = mount(HomePins, { props: { workspace, wide: true }, global })
      await flushPromises()
      expect(wrapper.findAll('article strong').map(el => el.text())).toEqual(['Active pinned task'])
      await wrapper.get('[aria-haspopup=dialog]').trigger('click')
      await flushPromises()
      const picker = wrapper.get('dialog')
      const taskFilter = picker.findAll('button').find(b => b.text() === 'Task')
      expect(taskFilter).toBeDefined()
      await taskFilter!.trigger('click')
      expect(picker.text()).toContain('Active open task')
      expect(picker.text()).not.toContain('Finished pinned task')
      expect(picker.text()).not.toContain('Finished open task')
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['task:active-pinned', 'task:done-pinned'])
    } finally {
      if (originalShow) dialog.showModal = originalShow
      else Reflect.deleteProperty(dialog, 'showModal')
      if (originalClose) dialog.close = originalClose
      else Reflect.deleteProperty(dialog, 'close')
    }
  })

  it('links to Manage and offers Undo after unpinning a sole artifact without deleting it', async () => {
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...item }] })
    vi.mocked(api.patch).mockResolvedValue({ ...item, saved: false })
    const wrapper = mount(HomePins, { attachTo: document.body, props: { workspace, wide: true }, global })
    await flushPromises()
    await vi.dynamicImportSettled()
    await wrapper.get('.dots').trigger('click')
    await flushPromises()
    const actions = document.querySelectorAll<HTMLElement>('.pin-menu [role="menuitem"]')
    expect([...actions].map(el => el.textContent)).toEqual(['Manage', 'Remove from Home'])
    expect(actions[0].getAttribute('href')).toBe('/artifacts/weekly?manage=1')
    actions[1].click()
    await flushPromises()
    expect(api.patch).toHaveBeenCalledWith(url, { saved: false })
    expect(api.del).not.toHaveBeenCalled()
    expect(wrapper.find('article').exists()).toBe(false)
    vi.mocked(api.patch).mockResolvedValue({ ...item })
    await settle(true)
    expect(api.patch).toHaveBeenLastCalledWith(url, { saved: true })
    expect(wrapper.get('article strong').text()).toBe(item.title)
  })

  it('always lists active saved pins even when previews were previously expanded', async () => {
    localStorage.setItem('ciao.home.personal.expanded', 'true')
    vi.mocked(api.get).mockResolvedValue({ artifacts: [item, { ...item, id: 'hidden', saved: false }, { ...item, id: 'old', archived: true }] })
    const wrapper = mount(HomePins, { props: { workspace, wide: true }, global })
    await flushPromises()
    expect(api.get).toHaveBeenCalledWith('/api/artifacts?workspace=personal')
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(wrapper.findAll('.list article')).toHaveLength(1)
    expect(wrapper.findAll('.home-pins-head button')).toHaveLength(1)
    expect(wrapper.get('.home-pins-head button').attributes('aria-label')).toBe('Add')
    expect(wrapper.get('.home-pins-head button').text()).toBe('＋')
    expect(wrapper.get('article time').attributes('aria-label')).toContain('Last updated')
    expect(wrapper.get('article time').text()).not.toContain('Last updated')
    expect(wrapper.get('article a').attributes('href')).toBe('/artifacts/weekly')
  })

  it('keeps failed reads distinct from an empty library and saves to Home', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ artifacts: [{ ...item, saved: false }] })
    const wrapper = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('offline')
    await click(wrapper, 'Retry')
    vi.mocked(api.patch).mockResolvedValue(item)
    wrapper.getComponent(SwipeRow).vm.$emit('right')
    await flushPromises()
    expect(api.patch).toHaveBeenCalledWith(url, { saved: true })
    expect(wrapper.getComponent(SwipeRow).props('rightLabel')).toBe('Unpin from Home')
    wrapper.unmount()
    vi.mocked(api.patch).mockResolvedValue({ ...item, saved: false })
    const opened = await detail()
    await settle(true)
    expect(api.patch).toHaveBeenLastCalledWith(url, { saved: false })
    expect(opened.get('[aria-label="Pin to Home"]').attributes('aria-pressed')).toBe('false')
  })

  it('reports a failed pin after leaving the library', async () => {
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...item }] })
    let reject!: (error: Error) => void
    vi.mocked(api.patch).mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    const wrapper = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    wrapper.getComponent(SwipeRow).vm.$emit('right')
    wrapper.unmount()
    reject(new Error('offline'))
    await flushPromises()
    expect(useProjectStore().toasts[0].body).toContain('offline')
    expect(useArtifactIndexes().forWorkspace(workspace).items.value?.[0].saved).toBe(true)
  })

  it('hides a pending archive even after navigation and refetch, and undoes without writing', async () => {
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...item }] })
    const wrapper = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    wrapper.getComponent(SwipeRow).vm.$emit('left')
    await flushPromises()
    expect(wrapper.find('.list-row').exists()).toBe(false)
    expect(useProjectStore().toasts[0].body).toContain('pauses linked schedules')
    wrapper.unmount()
    const returned = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    expect(returned.find('.list-row').exists()).toBe(false)
    await settle(true)
    expect(api.patch).not.toHaveBeenCalled()
    expect(returned.get('.list-row').text()).toContain(item.title)
  })

  it.each(['workspace', 'failure'])('recovers a deferred archive after %s', async reason => {
    const view = await detail()
    await click(view, 'Manage')
    await click(view, 'Archive')
    view.unmount()
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...item }] })
    const library = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    expect(library.find('.list-row').exists()).toBe(false)
    if (reason === 'workspace') useProjectStore().activeWorkspace = 'work'
    vi.mocked(api.patch).mockRejectedValueOnce(new Error('Busy'))
    await settle(false)
    expect(api.patch).toHaveBeenCalledTimes(reason === 'workspace' ? 0 : 1)
    expect(useProjectStore().toasts[0].variant).toBe('error')
    expect(library.get('.list-row').text()).toContain(item.title)
  })

  it('keeps the archive hidden through a slow PATCH and a concurrent refresh', async () => {
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...item }] })
    const library = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    let finish!: (result: Artifact) => void
    vi.mocked(api.patch).mockReturnValueOnce(new Promise<Artifact>(resolve => { finish = resolve }))
    library.getComponent(SwipeRow).vm.$emit('left')
    await settle(false)
    expect(api.patch).toHaveBeenCalledWith(url, { archived: true })
    await useArtifactIndexes().forWorkspace(workspace).load()
    expect(library.find('.list-row').exists()).toBe(false)
    finish({ ...item, archived: true })
    await flushPromises()
    expect(library.find('.list-row').exists()).toBe(false)
    await click(library, 'Archived')
    expect(library.get('.list-row').text()).toContain(item.title)
  })

  it('optimistically restores an archived row and undoes without touching schedules', async () => {
    const archived = { ...item, archived: true }
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...archived }] })
    const library = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    await click(library, 'Archived')
    const row = library.getComponent(SwipeRow)
    expect(row.props('rightLabel')).toBe('Restore artifact')
    expect(row.props('leftLabel')).toBe('')
    row.vm.$emit('right')
    await flushPromises()
    expect(api.patch).not.toHaveBeenCalled()
    expect(library.find('.list-row').exists()).toBe(false)
    await click(library, 'Show active')
    expect(library.getComponent(SwipeRow).props('disabled')).toBe(true)
    library.getComponent(SwipeRow).vm.$emit('left')
    expect(useProjectStore().toasts).toHaveLength(1)
    await settle(true)
    expect(api.patch).not.toHaveBeenCalled()
    await click(library, 'Archived')
    expect(library.get('.list-row').text()).toContain(item.title)
    library.getComponent(SwipeRow).vm.$emit('right')
    vi.mocked(api.patch).mockResolvedValueOnce({ ...item })
    await settle(false)
    expect(api.patch).toHaveBeenCalledWith(url, { archived: false, resume_schedules: false })
    await click(library, 'Show active')
    expect(library.getComponent(SwipeRow).props('disabled')).toBe(false)
  })

  it.each(['workspace', 'failure'])('rolls back a pending restore on %s after navigation', async reason => {
    const archived = { ...item, archived: true, schedules: [schedule] }
    const view = await detail(archived)
    await click(view, 'Restore artifact')
    view.unmount()
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...archived }] })
    const library = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    const returned = await detail(archived)
    expect(library.getComponent(SwipeRow).props('disabled')).toBe(true)
    expect(returned.get('.tools').text()).toContain('Open chat')
    expect(returned.get('.tools button').attributes('disabled')).toBeDefined()
    if (reason === 'workspace') useProjectStore().activeWorkspace = 'work'
    let fail!: (reason: Error) => void
    vi.mocked(api.patch).mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    await settle(false)
    if (reason === 'failure') {
      expect(library.getComponent(SwipeRow).props('disabled')).toBe(true)
      fail(new Error('Schedule store unavailable'))
      await flushPromises()
    }
    expect(api.patch).toHaveBeenCalledTimes(reason === 'workspace' ? 0 : 1)
    expect(useProjectStore().toasts[0].variant).toBe('error')
    expect(returned.get('.tools').text()).toContain('Restore artifact')
    expect(library.find('.list-row').exists()).toBe(false)
    await click(library, 'Archived')
    expect(library.getComponent(SwipeRow).props('disabled')).toBe(false)
  })

  it('creates a copy from the viewer only on confirmation', async () => {
    vi.mocked(api.post).mockResolvedValue(item)
    const wrapper = mount(CreateArtifact, { props: { path: 'Reports/weekly.html', chatId: 'source' }, global })
    await click(wrapper, 'Create artifact')
    expect(api.post).not.toHaveBeenCalled()
    expect(pendingPrompt.value?.value).toBe('weekly')
    pendingPrompt.value!.resolve('Weekly budget')
    await flushPromises()
    expect(api.get).not.toHaveBeenCalled()
    expect(api.post).toHaveBeenCalledWith('/api/artifacts', expect.objectContaining({
      title: item.title, workspace, path: 'Reports/weekly.html', origin_chat_id: 'source',
    }))
  })

  it.each([false, true])('pins a managed copy in place without a navigation (modal %s)', async modal => {
    const source = '/reports/weekly.html'
    const store = discussion(source)
    const viewer = useFileViewerStore()
    await router.push('/chat/side?context=keep')
    if (modal) Object.assign(viewer, { isOpen: true, path: source, chatId: 'side', sharedPinChatId: 'side' })
    const open = vi.spyOn(viewer, 'openSharedPin').mockResolvedValue(true)
    vi.mocked(api.post).mockResolvedValueOnce({ ...item, origin_chat_id: 'side' })
    vi.mocked(api.patch).mockResolvedValue({ ...store.chats[0], pinned_file_path: path, pin_revision: 8 })
    const wrapper = mount(CreateArtifact, { props: { path: source, chatId: 'side', modal }, global })
    await click(wrapper, 'Create artifact')
    pendingPrompt.value!.resolve(item.title)
    await flushPromises()
    expect(api.post).toHaveBeenNthCalledWith(2, '/api/artifacts/weekly/chat?workspace=personal')
    expect(api.patch).toHaveBeenCalledWith('/api/chats/side', { pin: { path, expected_revision: 7 } })
    expect(store.pinnedFileFor('side')).toBe(path)
    expect(router.currentRoute.value.fullPath).toBe('/chat/side?context=keep')
    if (modal) expect(open).toHaveBeenCalledWith(path, 'side')
    else expect(open).not.toHaveBeenCalled()
  })

  it.each(['/newer.html', '/weekly.html'])('protects a newer pin revision even if restored to %s', async latest => {
    const store = discussion('/weekly.html')
    await router.push('/chat/side')
    vi.mocked(api.post).mockImplementationOnce(async () => {
      store.applyChatPinState('side', { path: '/newer.html', revision: 8, dismissed_paths: [] })
      store.applyChatPinState('side', { path: latest, revision: 9, dismissed_paths: [] })
      return item
    })
    const wrapper = mount(CreateArtifact, { props: { path: '/weekly.html', chatId: 'side' }, global })
    await click(wrapper, 'Create artifact')
    pendingPrompt.value!.resolve(item.title)
    await flushPromises()
    expect(api.patch).not.toHaveBeenCalled()
    expect(store.pinnedFileFor('side')).toBe(latest)
    expect(router.currentRoute.value.path).toBe('/chat/side')
  })

  it('opens the library destination when a scheduled run cannot own the import', async () => {
    discussion('/weekly.html')
    await router.push('/chat/side')
    vi.mocked(api.post).mockResolvedValueOnce(item).mockResolvedValueOnce({ chat_id: 'dedicated', path })
    const wrapper = mount(CreateArtifact, { props: { path: '/weekly.html', chatId: 'side' }, global })
    await click(wrapper, 'Create artifact')
    pendingPrompt.value!.resolve(item.title)
    await flushPromises()
    expect(api.patch).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/artifacts/weekly')
  })

  it('closes a stale shared preview when another device wins the pin write', async () => {
    discussion('/weekly.html')
    await router.push('/chat/side')
    const viewer = useFileViewerStore()
    Object.assign(viewer, { isOpen: true, path: '/weekly.html', chatId: 'side', sharedPinChatId: 'side' })
    vi.mocked(api.post).mockResolvedValueOnce(item)
    vi.mocked(api.patch).mockRejectedValue({ status: 409, payload: {
      error: 'pin_revision_conflict', pin: { path: '/newer.html', revision: 8, dismissed_paths: [] },
    } })
    const wrapper = mount(CreateArtifact, { props: { path: '/weekly.html', chatId: 'side', modal: true }, global })
    await click(wrapper, 'Create artifact')
    pendingPrompt.value!.resolve(item.title)
    await flushPromises()
    expect(viewer.isOpen).toBe(false)
    expect(useProjectStore().pinnedFileFor('side')).toBe('/newer.html')
  })

  it('uses a resolved chat viewer path directly without matching another same-named file', async () => {
    vi.mocked(api.post).mockResolvedValue(item)
    const path = '/install/personal/reports/weekly.html'
    const wrapper = mount(CreateArtifact, { props: { path, chatId: 'source' }, global })
    await click(wrapper, 'Create artifact')
    pendingPrompt.value!.resolve(item.title)
    await flushPromises()
    expect(api.get).not.toHaveBeenCalled()
    expect(api.post).toHaveBeenCalledWith('/api/artifacts', expect.objectContaining({ path }))
  })

  it('keeps one sandboxed preview across file and schedule management without creating a chat', async () => {
    const open = vi.spyOn(useFileViewerStore(), 'open').mockResolvedValue(true)
    const wrapper = await detail({ schedules: [schedule] })
    const frame = wrapper.get('iframe')
    expect(frame.attributes('sandbox')).toBe('allow-scripts')
    expect(frame.attributes('src')).toBe('/api/artifacts/weekly/preview?workspace=personal&revision=abc')
    expect(wrapper.find('aside').exists()).toBe(false)
    await click(wrapper, 'Manage')
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.get('a[href="/schedules?artifact_id=weekly"]').text()).toBe('Keep updated')
    expect(wrapper.get('a[href="/chat/run"]').text()).toBe('Last run')
    expect(wrapper.text()).toContain('failed')
    await click(wrapper, 'Files')
    await click(wrapper, 'data.json')
    expect(open).toHaveBeenCalledWith('vault/Artifacts/weekly/data.json')
    await click(wrapper, 'Manage')
    expect(wrapper.get('iframe').element).toBe(frame.element)
  })

  it('renames and unpins from the header and keeps the preview on refresh failure', async () => {
    const wrapper = await detail()
    const frame = wrapper.get('iframe').element
    vi.mocked(api.patch).mockResolvedValueOnce({ ...item, title: 'Budget' })
      .mockResolvedValueOnce({ ...item, title: 'Budget', saved: false })
    await click(wrapper, item.title)
    pendingPrompt.value!.resolve('Budget')
    await flushPromises()
    expect(api.patch).toHaveBeenCalledWith(url, { title: 'Budget' })
    expect(wrapper.get('h1').text()).toBe('Budget')
    await wrapper.get('[aria-label="Unpin from Home"]').trigger('click')
    await flushPromises()
    expect(api.patch).toHaveBeenCalledWith(url, { saved: false })
    expect(wrapper.get('[aria-label="Pin to Home"]').attributes('aria-pressed')).toBe('false')
    await click(wrapper, 'Manage')
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ ...item, revision: 'new' })
    await wrapper.get('[aria-label="Refresh"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('Offline')
    expect(wrapper.get('iframe').element).toBe(frame)
    await click(wrapper, 'Retry')
    expect(wrapper.get('iframe').attributes('src')).toContain('revision=new')
  })

  it('retries initial and Activity errors and shows empty history without replacing the frame', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Unavailable'))
    const wrapper = await detail()
    expect(wrapper.find('iframe').exists()).toBe(false)
    await click(wrapper, 'Retry')
    const frame = wrapper.get('iframe').element
    await click(wrapper, 'Manage')
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ history: [] })
    await click(wrapper, 'Activity')
    expect(wrapper.get('.drawer [role=alert]').text()).toContain('Offline')
    await click(wrapper, 'Retry')
    expect(wrapper.text()).toContain('No previous revisions.')
    expect(wrapper.get('iframe').element).toBe(frame)
  })

  it('opens the ordinary chat and keeps its initial pin without a redundant write', async () => {
    discussion()
    const open = vi.spyOn(useFileViewerStore(), 'openSharedPin')
    const wrapper = await detail({ origin_chat_id: '' }, false)
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.get('iframe').attributes('title')).toBe(item.title)
    expect(router.currentRoute.value.path).toBe('/artifacts/weekly')
    await click(wrapper, 'Start chat')
    expect(api.post).toHaveBeenCalledWith('/api/artifacts/weekly/chat?workspace=personal')
    expect(api.patch).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/chat/side')
    expect(wrapper.emitted('opening')).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()
  })

  it('opens the shared HTML viewer over the chat on mobile', async () => {
    discussion()
    const open = vi.spyOn(useFileViewerStore(), 'openSharedPin').mockResolvedValue(true)
    await click(await detail({ chat_id: 'side' }, false, true), 'Open chat')
    expect(router.currentRoute.value.path).toBe('/chat/side')
    expect(open).toHaveBeenCalledWith(path, 'side')
  })

  it('repins using the acknowledged revision when a different file is open', async () => {
    const store = discussion('/other.html')
    vi.mocked(api.patch).mockResolvedValue({ ...store.chats[0], pinned_file_path: path, pin_revision: 8 })
    await click(await detail(), 'Open chat')
    expect(api.patch).toHaveBeenCalledWith('/api/chats/side', { pin: { path, expected_revision: 7 } })
    expect(store.pinnedFileFor('side')).toBe(path)
    expect(router.currentRoute.value.path).toBe('/chat/side')
  })

  it('never overwrites a newer server pin or opens a stale mobile preview after conflict', async () => {
    const store = discussion('/other.html')
    const open = vi.spyOn(useFileViewerStore(), 'openSharedPin')
    vi.mocked(api.patch).mockRejectedValue({ status: 409, payload: {
      error: 'pin_revision_conflict', pin: { path: '/newer.html', revision: 8, dismissed_paths: [] },
    } })
    const wrapper = await detail({}, false, true)
    await click(wrapper, 'Open chat')
    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(store.pinnedFileFor('side')).toBe('/newer.html')
    expect(router.currentRoute.value.path).toBe('/artifacts/weekly')
    expect(wrapper.get('[role=alert]').text()).toContain('Try again')
    expect(open).not.toHaveBeenCalled()
  })

  it('does not pin or navigate if the user left while the chat was being prepared', async () => {
    discussion('/other.html')
    let resolve!: (result: unknown) => void
    vi.mocked(api.post).mockReturnValueOnce(new Promise(done => { resolve = done }))
    await click(await detail(), 'Open chat')
    await router.push('/elsewhere')
    resolve({ chat_id: 'side', path })
    await flushPromises()
    expect(api.patch).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/elsewhere')
  })

  it.each(['chat_id', 'origin_chat_id'])('protects the %s pin from updates during resolution', async field => {
    const store = discussion('/other.html')
    vi.mocked(api.post).mockImplementationOnce(async () => {
      store.applyChatPinState('side', { path: '/newer.html', revision: 8, dismissed_paths: [] })
      return { chat_id: 'side', path }
    })
    const wrapper = await detail({ [field]: 'side' }, false)
    await click(wrapper, 'Open chat')
    expect(api.patch).not.toHaveBeenCalled()
    expect(store.pinnedFileFor('side')).toBe('/newer.html')
    expect(wrapper.get('[role=alert]').text()).toContain('Try again')
  })

  it('offers management instead of reimporting the managed HTML and notices scheduled revisions', async () => {
    vi.mocked(api.get).mockResolvedValueOnce(item).mockResolvedValue({ ...item, revision: 'newer', title: 'Renamed' })
    const wrapper = mount(CreateArtifact, { props: { path, chatId: 'side' }, global })
    await flushPromises()
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(wrapper.emitted('published')).toHaveLength(1)
    expect(wrapper.emitted('artifact-title')).toEqual([[''], [item.title], ['Renamed']])
    await click(wrapper, 'Manage')
    expect(router.currentRoute.value.fullPath).toBe('/artifacts/weekly?manage=1')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('requires pausing active schedules before relinking and shows the next run', async () => {
    const wrapper = await detail({ schedules: [{ ...schedule, enabled: true, next_run: item.updated_at }] })
    await click(wrapper, 'Manage')
    expect(wrapper.text()).toContain('Next run')
    expect(wrapper.get('select').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('Pause linked schedules')
  })

  it('opens management directly and offers a new discussion after a project change', async () => {
    const store = useProjectStore()
    store.projects = [project]
    vi.mocked(api.patch).mockResolvedValue({ ...item, project_id: 'one', origin_chat_id: '' })
    const wrapper = await detail({ chat_id: 'original' }, true)
    await wrapper.get('select').setValue('one')
    await flushPromises()
    expect(api.patch).toHaveBeenCalledWith(url, { project_id: 'one' })
    expect(wrapper.get('.facts a').attributes('href')).toBe('/project/one')
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.get('.tools').text()).toContain('Start chat')
  })

  it('restores only a confirmed previous revision', async () => {
    const wrapper = await detail()
    const preview = wrapper.get('iframe').element
    vi.mocked(api.get).mockResolvedValue({ history: [{ ...item, revision: 'older' }] })
    vi.mocked(api.post).mockResolvedValue({ ...item, revision: 'new' })
    await click(wrapper, 'Manage')
    await click(wrapper, 'Activity')
    await click(wrapper, 'Restore revision')
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.get('iframe').element).toBe(preview)
    await confirm(true)
    expect(api.post).toHaveBeenCalledWith('/api/artifacts/weekly/restore?workspace=personal', { revision: 'older', expected_revision: item.revision })
    expect(wrapper.get('iframe').element).toBe(preview)
    expect(wrapper.find('.revision').exists()).toBe(false)
  })

  it('requires archive and explicit confirmation before deleting', async () => {
    const wrapper = await detail()
    expect(wrapper.text()).not.toContain('Delete permanently')
    vi.mocked(api.patch).mockResolvedValue({ ...item, archived: true })
    await click(wrapper, 'Manage')
    await click(wrapper, 'Archive')
    expect(pendingConfirm.value).toBeFalsy()
    expect(api.patch).not.toHaveBeenCalled()
    await settle(false)
    expect(api.patch).toHaveBeenCalledWith(url, { archived: true })
    expect(wrapper.get('header').text()).toContain('Restore artifact')
    expect(wrapper.text()).not.toContain('Delete permanently')
    await click(wrapper, 'Manage')
    expect(wrapper.get('footer').text()).toBe('Delete permanently')
    await click(wrapper, 'Delete permanently')
    await confirm(false)
    expect(api.del).not.toHaveBeenCalled()
    await click(wrapper, 'Delete permanently')
    await confirm(true)
    expect(api.del).toHaveBeenCalledWith(url + '&confirm=weekly')
    expect(router.currentRoute.value.path).toBe('/artifacts')
  })

  it('keeps paused schedule markers through Undo so a second restore can resume schedules', async () => {
    const wrapper = await detail({ archived: true, schedules: [schedule] }, false)
    await click(wrapper, 'Manage')
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('Delete permanently')
    expect(wrapper.get('a[href="/schedules"]').text()).toBe('Automations')
    await click(wrapper, 'Restore artifact')
    expect(api.patch).not.toHaveBeenCalled()
    expect(wrapper.get('header').text()).not.toContain('Restore artifact')
    await click(wrapper, 'Open chat')
    expect(api.post).not.toHaveBeenCalled()
    await settle(true)
    expect(api.patch).not.toHaveBeenCalled()
    expect(wrapper.get('header').text()).toContain('Restore artifact')
    await wrapper.get('input[type=checkbox]').setValue(true)
    await click(wrapper, 'Restore artifact')
    expect(api.patch).not.toHaveBeenCalled()
    vi.mocked(api.patch).mockResolvedValue({ ...item, schedules: [{ ...schedule, enabled: true }] })
    await settle(false)
    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(api.patch).toHaveBeenCalledWith(url, { archived: false, resume_schedules: true })
    expect(wrapper.get('.tools button').attributes('disabled')).toBeUndefined()
  })
})
