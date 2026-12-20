// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { api } from '../../lib/api'
import type { Artifact } from '../../lib/artifacts'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import { pendingConfirm } from '../../lib/confirm'
import { pendingPrompt } from '../../lib/prompt'
import { useProjectStore } from '../../stores/projects'
import { useFileViewerStore } from '../../stores/fileViewer'
import ArtifactView from '../ArtifactView.vue'
import ArtifactGallery from '../ArtifactGallery.vue'
import CreateArtifact from '../CreateArtifact.vue'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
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
  localStorage.removeItem('ciao.artifacts.list')
  setActivePinia(createPinia())
  useProjectStore().bootstrapped = true
  await router.push('/artifacts/weekly')
})
const path = '/install/vault/Artifacts/active/weekly/index.html'
async function detail(overrides: Partial<Artifact> = {}, manage = true, mobile = false) {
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

describe('Artifact library', () => {
  it('refreshes Home on return and keeps the last summary visible alongside failures', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ artifacts: [item] })
      .mockResolvedValue({ artifacts: [{ ...item, summary: 'Previous figures', schedules: [schedule] }] })
    const wrapper = mount(ArtifactGallery, { props: { workspace, home: true }, global })
    await flushPromises()
    expect(wrapper.text()).toContain('Added totals')
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.text()).toContain('Last update failed')
    expect(wrapper.text()).toContain('Previous figures')
  })

  it('filters by project link and searches the matching titles and summaries', async () => {
    useProjectStore().projects = [project]
    await router.push('/artifacts?project_id=one')
    vi.mocked(api.get).mockResolvedValue({ artifacts: [{ ...item, project_id: 'one' }, { ...item, id: 'other', title: 'Other' }] })
    const wrapper = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    expect(wrapper.findAll('.entry')).toHaveLength(1)
    await wrapper.get('input').setValue('no match')
    expect(wrapper.text()).toContain('No matching artifacts')
    await click(wrapper, 'Clear filters')
    expect(wrapper.findAll('.entry')).toHaveLength(2)
  })

  it('only loads inert thumbnails for active saved artifacts on Home and remembers list view', async () => {
    vi.mocked(api.get).mockResolvedValue({ artifacts: [item, { ...item, id: 'hidden', saved: false }, { ...item, id: 'old', archived: true }] })
    const wrapper = mount(ArtifactGallery, { props: { workspace, home: true }, global })
    await flushPromises()
    expect(api.get).toHaveBeenCalledWith('/api/artifacts?workspace=personal')
    expect(wrapper.findAll('iframe')).toHaveLength(1)
    expect(wrapper.get('iframe').attributes('sandbox')).toBe('')
    expect(wrapper.get('iframe').attributes('src')).toContain('thumbnail=1')
    expect(wrapper.get('.entry a').attributes('href')).toBe('/artifacts/weekly')
    await wrapper.get('[aria-label="List view"]').trigger('click')
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(localStorage.getItem('ciao.artifacts.list')).toBe('true')
  })

  it('keeps failed reads distinct from an empty library and saves to Home', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ artifacts: [{ ...item, saved: false }] })
    const wrapper = mount(ArtifactGallery, { props: { workspace }, global })
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('offline')
    await click(wrapper, 'Retry')
    vi.mocked(api.patch).mockResolvedValue(item)
    await click(wrapper, 'Save to Home')
    expect(api.patch).toHaveBeenCalledWith(url, { saved: true })
    expect(wrapper.get('.save').attributes('aria-pressed')).toBe('true')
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

  it('manages files and links the failed run without creating a chat or loading another preview', async () => {
    const open = vi.spyOn(useFileViewerStore(), 'open').mockResolvedValue(true)
    const wrapper = await detail({ schedules: [schedule] })
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.get('a[href="/schedules?artifact_id=weekly"]').text()).toBe('Keep updated')
    expect(wrapper.get('a[href="/chat/run"]').text()).toBe('Last run')
    expect(wrapper.text()).toContain('failed')
    await click(wrapper, 'Files')
    await click(wrapper, 'data.json')
    expect(open).toHaveBeenCalledWith('vault/Artifacts/weekly/data.json')
  })

  it('opens the ordinary chat and keeps its initial pin without a redundant write', async () => {
    discussion()
    const open = vi.spyOn(useFileViewerStore(), 'openSharedPin')
    const wrapper = await detail({}, false)
    expect(api.post).toHaveBeenCalledWith('/api/artifacts/weekly/chat?workspace=personal')
    expect(api.patch).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/chat/side')
    expect(wrapper.emitted('opening')).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()
  })

  it('opens the shared HTML viewer over the chat on mobile', async () => {
    discussion()
    const open = vi.spyOn(useFileViewerStore(), 'openSharedPin').mockResolvedValue(true)
    await detail({}, false, true)
    expect(router.currentRoute.value.path).toBe('/chat/side')
    expect(open).toHaveBeenCalledWith(path, 'side')
  })

  it('repins using the acknowledged revision when a different file is open', async () => {
    const store = discussion('/other.html')
    vi.mocked(api.patch).mockResolvedValue({ ...store.chats[0], pinned_file_path: path, pin_revision: 8 })
    await detail({}, false)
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
    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(store.pinnedFileFor('side')).toBe('/newer.html')
    expect(router.currentRoute.value.path).toBe('/artifacts/weekly')
    expect(wrapper.get('[role=alert]').text()).toContain('Retry')
    expect(open).not.toHaveBeenCalled()
  })

  it('does not pin or navigate if the user left while the chat was being prepared', async () => {
    discussion('/other.html')
    let resolve!: (result: unknown) => void
    vi.mocked(api.post).mockReturnValueOnce(new Promise(done => { resolve = done }))
    await detail({}, false)
    await router.push('/elsewhere')
    resolve({ chat_id: 'side', path })
    await flushPromises()
    expect(api.patch).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/elsewhere')
  })

  it('leaves a socket update received during chat resolution untouched', async () => {
    const store = discussion('/other.html')
    vi.mocked(api.post).mockImplementationOnce(async () => {
      store.applyChatPinState('side', { path: '/newer.html', revision: 8, dismissed_paths: [] })
      return { chat_id: 'side', path }
    })
    const wrapper = await detail({ chat_id: 'side' }, false)
    expect(api.patch).not.toHaveBeenCalled()
    expect(store.pinnedFileFor('side')).toBe('/newer.html')
    expect(wrapper.get('[role=alert]').text()).toContain('Retry')
  })

  it('offers management instead of reimporting the managed HTML and notices scheduled revisions', async () => {
    vi.mocked(api.get).mockResolvedValueOnce(item).mockResolvedValue({ ...item, revision: 'newer' })
    const wrapper = mount(CreateArtifact, { props: { path, chatId: 'side' }, global })
    await flushPromises()
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(wrapper.emitted('published')).toHaveLength(1)
    await click(wrapper, 'Manage')
    expect(router.currentRoute.value.fullPath).toBe('/artifacts/weekly?manage=1')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('requires pausing active schedules before relinking and shows the next run', async () => {
    const wrapper = await detail({ schedules: [{ ...schedule, enabled: true, next_run: item.updated_at }] })
    expect(wrapper.text()).toContain('Next run')
    expect(wrapper.get('select').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('Pause linked schedules')
  })

  it('leaves the previous chat alone on project change and offers a fresh landing link', async () => {
    const store = useProjectStore()
    store.projects = [project]
    vi.mocked(api.patch).mockResolvedValue({ ...item, project_id: 'one' })
    const wrapper = await detail({ chat_id: 'original' })
    await wrapper.get('select').setValue('one')
    await flushPromises()
    expect(api.patch).toHaveBeenCalledWith(url, { project_id: 'one' })
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.get('a[href="/artifacts/weekly"]').text()).toBe('Open chat')
  })

  it('restores only a confirmed previous revision', async () => {
    const wrapper = await detail()
    vi.mocked(api.get).mockResolvedValue({ history: [{ ...item, revision: 'older' }] })
    vi.mocked(api.post).mockResolvedValue({ ...item, revision: 'new' })
    await click(wrapper, 'Activity')
    await click(wrapper, 'Restore revision')
    expect(api.post).not.toHaveBeenCalled()
    await confirm(true)
    expect(api.post).toHaveBeenCalledWith('/api/artifacts/weekly/restore?workspace=personal', { revision: 'older', expected_revision: item.revision })
    expect(wrapper.find('.revision').exists()).toBe(false)
  })

  it('requires archive and explicit confirmation before deleting', async () => {
    const wrapper = await detail()
    expect(wrapper.text()).not.toContain('Delete permanently')
    vi.mocked(api.patch).mockResolvedValue({ ...item, archived: true })
    await click(wrapper, 'Archive')
    await confirm(true)
    expect(api.patch).toHaveBeenCalledWith(url, { archived: true })
    await click(wrapper, 'Delete permanently')
    await confirm(false)
    expect(api.del).not.toHaveBeenCalled()
    await click(wrapper, 'Delete permanently')
    await confirm(true)
    expect(api.del).toHaveBeenCalledWith(url + '&confirm=weekly')
    expect(router.currentRoute.value.path).toBe('/artifacts')
  })

  it('protects linked schedules from deletion and restores without resuming by default', async () => {
    const wrapper = await detail({ archived: true, schedules: [schedule] }, false)
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('Delete permanently')
    expect(wrapper.get('a[href="/schedules"]').text()).toBe('Automations')
    vi.mocked(api.patch).mockResolvedValue(item)
    await click(wrapper, 'Restore artifact')
    expect(api.patch).toHaveBeenCalledWith(url, { archived: false, resume_schedules: false })
  })
})
