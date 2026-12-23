// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import OnboardingFinishStage from '../OnboardingFinishStage.vue'
import { useProjectStore } from '../../../stores/projects'
import { api } from '../../../lib/api'

vi.mock('../../../lib/api', () => ({ api: { get: vi.fn() } }))

const context = { target: { kind: 'workspace' as const, name: 'personal' }, workspace: 'personal', revision: 1, provisioned: true }

function payloads() {
  vi.mocked(api.get).mockImplementation((url: string) => {
    if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal', provider_overrides: { claude: { model: 'opus' } } }] }) as never
    if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true }) as never
    if (url === '/api/local/backup/setup-prompt') return Promise.resolve({ context: { has_repo: true, has_commits: true, has_remote: true } }) as never
    if (url === '/api/settings/providers') return Promise.resolve({ connections: { claude: { ok: true, auth: 'signed in' } } }) as never
    if (url === '/api/schedules') return Promise.resolve([{ schedule_id: 'system-memory-curation@personal', scope: 'system', enabled: true, daily_time_utc: '08:00', timezone_name: 'Europe/Zurich' }]) as never
    return Promise.reject(new Error('unexpected')) as never
  })
}

beforeEach(() => { setActivePinia(createPinia()); vi.resetAllMocks() })

describe('OnboardingFinishStage', () => {
  it('reports an unverified remote as attention, not ready', async () => {
    payloads()
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain('A backup remote is set; not checked yet')
    expect(text).toContain('attention')
    // A chosen model is listed as set, not flagged for attention.
    expect(text).not.toContain('Ciaobot checks this on your first chat')
  })

  it('leaves out the first task on a short journey', async () => {
    payloads()
    const wrapper = mount(OnboardingFinishStage, { props: { context: { ...context, journey: 'short' as const }, busy: false } })
    await flushPromises()
    expect(wrapper.text()).toContain('Git and backup')
    expect(wrapper.find('#first-task').exists()).toBe(false)
  })

  it('reports readiness to the shell and never completes by itself', async () => {
    payloads()
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
    expect(wrapper.emitted('continue')).toBeUndefined()
  })

  it('creates and sends only on submit, keeping the text on failure', async () => {
    payloads()
    const store = useProjectStore()
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as typeof store.projects
    const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'c1' } as never)
    vi.spyOn(store, 'sendMessage').mockReturnValue(false)
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    expect(create).not.toHaveBeenCalled()
    const field = wrapper.getComponent({ name: 'DictationField' })
    field.vm.$emit('recording', true)
    await wrapper.get('textarea').setValue('Do a real')
    await wrapper.get('form').trigger('submit')
    expect(create).not.toHaveBeenCalled()
    await wrapper.get('textarea').setValue('Do a real task')
    field.vm.$emit('recording', false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('Do a real task')
    expect(wrapper.text()).toContain('still here')
  })

  it('offers the archive video without autoplay and the companion guide', async () => {
    payloads()
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    const video = wrapper.get('video')
    expect(video.attributes('autoplay')).toBeUndefined()
    expect(video.attributes('controls')).toBeDefined()
    expect(video.attributes('preload')).toBe('none')
    expect(wrapper.get('video source').attributes('src')).toContain('archive.mp4')
    expect(wrapper.html()).toContain('companions.html')
    expect(wrapper.text()).toContain('Dictation')
    expect(wrapper.text()).toContain('Keep this Mac awake in Settings → Preferences → This Mac')
  })
})

describe('OnboardingFinishStage focus on what needs attention', () => {
  it('lists only rows needing attention, with one fix link each', async () => {
    payloads()
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    const rows = wrapper.findAll('.summary-row')
    expect(rows.map(row => row.find('.summary-label').text()).sort()).toEqual(['Git and backup'])
    expect(rows.every(row => row.findAll('a').length === 1)).toBe(true)
    expect(wrapper.text()).not.toContain('File access')
    expect(wrapper.text()).not.toContain('Care timing')
  })

  it('says nothing needs attention and counts what was left for later', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true }) as never
      if (url === '/api/local/backup/setup-prompt') return Promise.resolve({ context: {} }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: {} }) as never
      if (url === '/api/schedules') return Promise.resolve([]) as never
      return Promise.reject(new Error('unexpected')) as never
    })
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    expect(wrapper.find('.summary-row').exists()).toBe(false)
    expect(wrapper.text()).toContain('Nothing needs attention.')
    // Rows the person left for later are counted, not called ready.
    expect(wrapper.text()).toContain('items were left for later')
    expect(wrapper.text()).not.toContain('looks ready')
  })

  it('keeps tools and the video behind a Tips disclosure and has no button row of its own', async () => {
    payloads()
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    const tips = wrapper.get('details.tips')
    expect(tips.attributes('open')).toBeUndefined()
    expect(tips.get('summary').text()).toBe('Tips')
    expect(tips.find('video').exists()).toBe(true)
    expect(tips.text()).toContain('Dictation')
    expect(wrapper.findAll('button').map(button => button.text())).toEqual(['Start task'])
  })
})

describe('OnboardingFinishStage refusals and unknowns', () => {
  it('keeps the text when the store refuses the send without throwing', async () => {
    payloads()
    const store = useProjectStore()
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as typeof store.projects
    vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'c1' } as never)
    vi.spyOn(store, 'sendMessage').mockReturnValue(false)
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    await wrapper.get('textarea').setValue('A task that will be refused')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('A task that will be refused')
    expect(wrapper.text()).toContain('still here')
    expect(wrapper.text()).not.toContain('Task sent in a new chat')
  })

  it('reports unknown, not deferred, when the workspace read fails', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/workspaces') return Promise.reject(new Error('offline')) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true }) as never
      if (url === '/api/local/backup/setup-prompt') return Promise.resolve({ context: {} }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: {} }) as never
      return Promise.resolve([]) as never
    })
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    const text = wrapper.text()
    expect(text.match(/unknown/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
    expect(text).not.toContain('No model chosen yet')
    expect(text).not.toContain('File access')
  })

  it('tells the shell when the draft changes', async () => {
    payloads()
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: false })
    await wrapper.get('textarea').setValue('Something to ask')
    await flushPromises()
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: true })
    await wrapper.get('textarea').setValue('')
    await flushPromises()
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: false })
  })
})

describe('OnboardingFinishStage location check', () => {
  it('reports the folder as unknown when the setup read fails but the registry answers', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.reject(new Error('offline')) as never
      if (url === '/api/local/backup/setup-prompt') return Promise.resolve({ context: {} }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: {} }) as never
      return Promise.resolve([]) as never
    })
    const wrapper = mount(OnboardingFinishStage, { props: { context, busy: false } })
    await flushPromises()
    expect(wrapper.text()).toContain('Could not read the folder')
    // The folder row must be unknown, not a skipped choice.
    const folderRow = wrapper.findAll('.summary-row')[0]
    expect(folderRow.text()).toContain('unknown')
    expect(folderRow.text()).not.toContain('deferred')
  })
})
