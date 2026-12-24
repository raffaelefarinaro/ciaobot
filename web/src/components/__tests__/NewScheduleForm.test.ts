// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { installI18n, languagePreference } from '../../i18n'
import { api } from '../../lib/api'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import { useTaskStore } from '../../stores/tasks'
import { useProjectStore } from '../../stores/projects'
import NewScheduleForm from '../NewScheduleForm.vue'
import { askConfirm } from '../../lib/confirm'

vi.mock('../../lib/confirm', () => ({ askConfirm: vi.fn() }))

const Stub = defineComponent({ render: () => h('div') })

const mounted: VueWrapper[] = []

async function mountForm(props: { artifactId?: string; initialProjectId?: string } = {}): Promise<VueWrapper> {
  const tasks = useTaskStore()
  tasks.fetchModels = vi.fn(async () => ({ status: 'success' as const, workspace: 'work', generation: 0 }))
  tasks.createSchedule = vi.fn(async () => {}) as unknown as typeof tasks.createSchedule
  const projects = useProjectStore()
  projects.activeWorkspace = 'work'
  projects.projects = [
    { project_id: 'proj-1', name: 'General', workspace: 'work', is_auto: true } as ProjectInfo,
    { project_id: 'proj-2', name: 'Research', workspace: 'work' } as ProjectInfo,
  ]
  const wrapper = mount(NewScheduleForm, {
    props,
    attachTo: document.body,
    global: { plugins: [installI18n], stubs: { ModelSelector: Stub } },
  })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

function railText(wrapper: VueWrapper) {
  return wrapper.find('.page-rail').text()
}

describe('NewScheduleForm', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })
  afterEach(() => {
    while (mounted.length) mounted.pop()?.unmount()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('keeps an unavailable artifact blocked through retries and workspace switches', async () => {
    const get = vi.spyOn(api, 'get')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ artifacts: [{ id: 'brief', title: 'Brief', archived: false }] })
      .mockResolvedValueOnce({ artifacts: [] })
    const wrapper = await mountForm({ artifactId: 'brief' })
    await wrapper.get('#nsf-frequency').setValue('manual')
    const create = wrapper.get<HTMLButtonElement>('button[type=submit]')
    expect(create.element.disabled).toBe(true)
    await wrapper.get('.nsf-note[role=alert] button').trigger('click')
    await flushPromises()
    expect(create.element.disabled).toBe(false)
    useProjectStore().activeWorkspace = 'personal'
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/api/artifacts?workspace=personal')
    expect(create.element.disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(useTaskStore().createSchedule).not.toHaveBeenCalled()
  })

  it('preserves a user-written prompt when selecting an artifact from an ordinary routine', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ artifacts: [{ id: 'brief', title: 'Brief', archived: false }] })
    const wrapper = await mountForm()
    await wrapper.get('#nsf-prompt').setValue('Update only the first section.')
    await wrapper.get('#nsf-target').setValue('artifact:brief')
    await wrapper.get('#nsf-frequency').setValue('interval')
    await wrapper.get('form').trigger('submit')
    expect(useTaskStore().createSchedule).toHaveBeenCalledWith(expect.objectContaining({
      artifactId: 'brief', frequency: 'interval', prompt: 'Update only the first section.',
    }))
  })

  it('keeps focus on the prompt when dismissing the real model picker by clicking it', async () => {
    const tasks = useTaskStore()
    tasks.fetchModels = vi.fn(async () => ({ status: 'success' as const, workspace: 'personal', generation: 0 }))
    const wrapper = mount(NewScheduleForm, { attachTo: document.body })
    mounted.push(wrapper)
    await flushPromises()
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()
    const prompt = wrapper.get<HTMLTextAreaElement>('#nsf-prompt').element
    prompt.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    prompt.focus()
    await flushPromises()
    expect(wrapper.find('.model-selector__popover').exists()).toBe(false)
    expect(document.activeElement).toBe(prompt)
  })

  it('starts in the originating project and allows the user to change it', async () => {
    const wrapper = await mountForm({ initialProjectId: 'proj-2' })
    const target = wrapper.get<HTMLSelectElement>('#nsf-target')
    expect(target.element.value).toBe('proj:proj-2')
    await target.setValue('proj:proj-1')
    expect(target.element.value).toBe('proj:proj-1')
  })

  it('asks before cancelling a changed project automation and skips confirmation after reverting', async () => {
    const wrapper = await mountForm({ initialProjectId: 'proj-2' })
    vi.mocked(askConfirm).mockResolvedValueOnce(false)
    await wrapper.get('#nsf-target').setValue('proj:proj-1')
    await wrapper.get('.nsf-cancel').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('cancel')).toBeUndefined()
    await wrapper.get('#nsf-target').setValue('proj:proj-2')
    await wrapper.get('.nsf-cancel').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('cancel')).toHaveLength(1)
    expect(askConfirm).toHaveBeenCalledTimes(1)
  })

  it('uses the detail page sections, prompt first, with no uppercase field labels', async () => {
    const wrapper = await mountForm()
    const headings = wrapper.findAll('.new-form h2').map(h => h.text())
    expect(headings).toEqual(['Prompt', 'When', 'Where it runs', 'Results'])
    expect(wrapper.find('.form-group').exists()).toBe(false)
  })

  it('offers dictation for the prompt before optional naming fields', async () => {
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage: vi.fn() } } })
    const wrapper = await mountForm()
    expect(wrapper.findAll('.dictation-field :is(input, textarea)').map(field => field.element.id))
      .toEqual(['nsf-prompt', 'nsf-title', 'nsf-description'])
    await wrapper.get('#nsf-prompt').setValue('Summarize new issues')
    await wrapper.get('#nsf-frequency').setValue('manual')
    const [prompt, title] = wrapper.findAllComponents({ name: 'DictationField' })
    title!.vm.$emit('recording', true)
    prompt!.vm.$emit('recording', true)
    title!.vm.$emit('recording', false)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    expect(useTaskStore().createSchedule).not.toHaveBeenCalled()
    await wrapper.get('#nsf-prompt').setValue('Summarize new issues weekly')
    prompt!.vm.$emit('recording', false)
    await wrapper.get('form').trigger('submit')
    expect(useTaskStore().createSchedule).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Summarize new issues weekly' }))
  })

  it('previews every-day runs when a weekly automation has no days', async () => {
    const wrapper = await mountForm()
    await wrapper.find('#nsf-time').setValue('08:00')
    expect(wrapper.text()).toContain('No days picked, so it runs every day.')
    expect(railText(wrapper)).toContain('Next run')
    expect(railText(wrapper)).toContain('Each run opens a new chat in General.')
  })

  it('switches weekday labels in place while preserving project names, prompt and weekday keys', async () => {
    const wrapper = await mountForm()
    const previous = languagePreference.value
    try {
      await wrapper.get('.nsf-day[aria-label="Monday"]').trigger('click')
      await wrapper.get('#nsf-time').setValue('08:00')
      await wrapper.get('#nsf-prompt').setValue('New task')
      languagePreference.value = 'it'
      await vi.waitFor(() => expect(wrapper.find('.nsf-day[aria-label="Lunedì"]').exists()).toBe(true))
      const monday = wrapper.get('.nsf-day[aria-label="Lunedì"]')
      expect(monday.text()).toBe('Lun')
      expect(monday.attributes('aria-pressed')).toBe('true')
      expect(railText(wrapper)).toContain('General')
      await wrapper.get('form').trigger('submit')
      expect(useTaskStore().createSchedule).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'New task', daysOfWeek: ['mon'], webProjectId: 'proj-1' }),
      )
    } finally {
      languagePreference.value = previous
    }
  })

  it('toggles weekdays as pressed buttons and submits them in week order', async () => {
    const wrapper = await mountForm()
    const tasks = useTaskStore()
    const day = (label: string) => wrapper.find(`.nsf-day[aria-label="${label}"]`)
    await day('Friday').trigger('click')
    await day('Monday').trigger('click')
    expect(day('Monday').attributes('aria-pressed')).toBe('true')
    await day('Friday').trigger('click')
    await day('Friday').trigger('click')
    await wrapper.find('#nsf-time').setValue('08:00')
    await wrapper.find('#nsf-prompt').setValue('Brief me')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(tasks.createSchedule).toHaveBeenCalledWith(
      expect.objectContaining({ daysOfWeek: ['mon', 'fri'], webProjectId: 'proj-1', archivePolicy: 'manual' }),
    )
    expect(wrapper.emitted('created')).toBeTruthy()
  })

  it('picks the archive policy from the Afterwards control', async () => {
    const wrapper = await mountForm()
    await wrapper.find('input[value="auto"]').setValue(true)
    expect(wrapper.find('.nsf-seg label.on').text()).toBe('Archive if nothing to judge')
  })

  it('drops the time of day for manual automations', async () => {
    const wrapper = await mountForm()
    await wrapper.find('#nsf-frequency').setValue('manual')
    expect(wrapper.find('#nsf-time').exists()).toBe(false)
    expect(railText(wrapper)).toContain('When you click Run')
  })

  it('creates from natural-language instructions without a command unless one is written', async () => {
    const wrapper = await mountForm()
    const tasks = useTaskStore()
    expect(wrapper.get<HTMLInputElement>('#nsf-command').element.value).toBe('')
    expect(wrapper.find('.nsf-command-approve').exists()).toBe(false)
    expect(wrapper.get<HTMLDetailsElement>('.nsf-details').element.open).toBe(false)
    await wrapper.find('#nsf-time').setValue('08:00')
    const prompt = 'Run git -C docs pull and summarise the changes.'
    await wrapper.find('#nsf-prompt').setValue(prompt)
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    const input = vi.mocked(tasks.createSchedule).mock.calls[0]?.[0]
    expect(input).toMatchObject({ prompt })
    expect(input).not.toHaveProperty('command')
  })

  it('submits a command the person wrote, trimmed and without an approval step', async () => {
    const wrapper = await mountForm()
    await wrapper.find('#nsf-time').setValue('08:00')
    await wrapper.find('#nsf-prompt').setValue('Summarise the changes.')
    await wrapper.find('#nsf-command').setValue('  ./check.sh ')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(useTaskStore().createSchedule).toHaveBeenCalledWith(expect.objectContaining({ command: './check.sh' }))
  })

  it('lets the person edit a command proposed for a project, but not run it unapproved', async () => {
    const projects = useProjectStore()
    projects.projects = [{ project_id: 'proj-1', name: 'General', workspace: 'work' } as ProjectInfo]
    const commitDraft = vi.fn().mockResolvedValue({ schedule: { id: 'saved' }, href: '/schedules/saved' })
    const wrapper = mount(NewScheduleForm, {
      props: { draft: { draftId: 'draft', workspace: 'work', fields: {
        prompt: 'Plan the day.', frequency: 'manual', project_id: 'proj-1', command: './day-off.sh',
      } }, commitDraft },
      global: { stubs: { ModelSelector: Stub } },
    })
    mounted.push(wrapper)
    await wrapper.get('[aria-label="Model choice"]').setValue('default')
    expect(wrapper.get('#nsf-target').attributes()).not.toHaveProperty('disabled')
    await wrapper.get('form').trigger('submit')
    expect(commitDraft).not.toHaveBeenCalled()
    await wrapper.get('.nsf-command-approve input').setValue(true)
    // A later change is a different command: it needs its own approval.
    await wrapper.get('#nsf-command').setValue('./other.sh')
    await wrapper.get('form').trigger('submit')
    expect(commitDraft).not.toHaveBeenCalled()
    await wrapper.get('.nsf-command-approve input').setValue(true)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(commitDraft).toHaveBeenCalledWith('draft', expect.objectContaining({
      command: './other.sh', approveCommand: true, webProjectId: 'proj-1',
    }))
  })

  it('creates a draft without its proposed command once the person clears it', async () => {
    const projects = useProjectStore()
    projects.projects = [{ project_id: 'proj-1', name: 'General', workspace: 'work' } as ProjectInfo]
    const commitDraft = vi.fn().mockResolvedValue({ schedule: { id: 'saved' }, href: '/schedules/saved' })
    const wrapper = mount(NewScheduleForm, {
      props: { draft: { draftId: 'draft', workspace: 'work', fields: {
        prompt: 'Plan the day.', frequency: 'manual', project_id: 'proj-1', command: './day-off.sh',
      } }, commitDraft },
      global: { stubs: { ModelSelector: Stub } },
    })
    mounted.push(wrapper)
    await wrapper.get('[aria-label="Model choice"]').setValue('default')
    await wrapper.get('#nsf-command').setValue('')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(commitDraft.mock.calls[0]?.[1]).not.toHaveProperty('command')
  })

  it('emits cancel from the Cancel button', async () => {
    const wrapper = await mountForm()
    await wrapper.find('.nsf-cancel').trigger('click')
    expect(wrapper.emitted('cancel')).toBeTruthy()
  })

  it('keeps omitted draft timing and target unresolved without writing', async () => {
    const projects = useProjectStore()
    projects.activeWorkspace = 'work'
    projects.projects = [{ project_id: 'proj-1', name: 'General', workspace: 'work', is_auto: true } as ProjectInfo]
    const tasks = useTaskStore()
    tasks.createSchedule = vi.fn() as unknown as typeof tasks.createSchedule
    const wrapper = mount(NewScheduleForm, {
      props: { draft: { draftId: 'draft', workspace: 'work', fields: { prompt: 'Check launch' } }, commitDraft: vi.fn() },
      global: { stubs: { ModelSelector: Stub } },
    })
    mounted.push(wrapper)
    await flushPromises()
    expect((wrapper.get('#nsf-frequency').element as HTMLSelectElement).value).toBe('')
    expect((wrapper.get('#nsf-target').element as HTMLSelectElement).value).toBe('')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    expect(tasks.createSchedule).not.toHaveBeenCalled()
  })

  it('sends title and description with ordinary creation', async () => {
    const wrapper = await mountForm()
    await wrapper.get('.nsf-details summary').trigger('click')
    await wrapper.get('#nsf-title').setValue('Launch')
    await wrapper.get('#nsf-description').setValue('Weekly review')
    await wrapper.get('#nsf-time').setValue('08:00')
    await wrapper.get('#nsf-prompt').setValue('Review')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(useTaskStore().createSchedule).toHaveBeenCalledWith(expect.objectContaining({ title: 'Launch', description: 'Weekly review' }))
  })

  it('retains edits after a refused draft creation and emits only the successful receipt', async () => {
    const projects = useProjectStore()
    projects.activeWorkspace = 'work'
    projects.projects = [{ project_id: 'proj-1', name: 'General', workspace: 'work' } as ProjectInfo]
    const receipt = { schedule: { id: 'saved' }, href: '/schedules/saved' }
    const commitDraft = vi.fn().mockRejectedValueOnce(new Error('Refused')).mockResolvedValueOnce(receipt)
    const wrapper = mount(NewScheduleForm, {
      props: { draft: { draftId: 'draft', workspace: 'work', fields: { prompt: 'Check', frequency: 'manual', project_id: 'proj-1' } }, commitDraft },
      global: { stubs: { ModelSelector: Stub } },
    })
    mounted.push(wrapper)
    await wrapper.get('[aria-label="Model choice"]').setValue('default')
    await wrapper.get('#nsf-prompt').setValue('Edited')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.findAll('[role="alert"]').some(alert => alert.text().includes('Refused'))).toBe(true)
    expect((wrapper.get('#nsf-prompt').element as HTMLTextAreaElement).value).toBe('Edited')
    expect(wrapper.emitted('created')).toBeUndefined()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.emitted('created')?.[0]).toEqual([receipt])
    expect(commitDraft).toHaveBeenCalledWith('draft', expect.objectContaining({ prompt: 'Edited', workspace: 'work', webProjectId: 'proj-1' }))
  })

  it.each(['manual', 'interval'])('omits an unresolved timezone for a %s draft', async (frequency) => {
    const projects = useProjectStore()
    projects.activeWorkspace = 'work'
    projects.projects = [{ project_id: 'proj-1', name: 'General', workspace: 'work' } as ProjectInfo]
    const commitDraft = vi.fn().mockResolvedValue({ schedule: { id: 'saved' }, href: '/schedules/saved' })
    const wrapper = mount(NewScheduleForm, {
      props: { draft: { draftId: 'draft', workspace: 'work', fields: {
        prompt: 'Check', frequency, project_id: 'proj-1', ...(frequency === 'interval' ? { interval_minutes: 10 } : {}),
      } }, commitDraft },
      global: { stubs: { ModelSelector: Stub } },
    })
    mounted.push(wrapper)
    await wrapper.get('[aria-label="Model choice"]').setValue('default')
    expect(wrapper.find('[aria-label="Timezone"]').exists()).toBe(false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(commitDraft).toHaveBeenCalledWith('draft', expect.objectContaining({ timezone: undefined }))
  })

  it('requires approval of the exact command and fixes the draft to its original chat', async () => {
    const projects = useProjectStore()
    projects.activeWorkspace = 'work'
    projects.projects = [{ project_id: 'proj-1', name: 'General', workspace: 'work' } as ProjectInfo]
    projects.chats = [{ chat_id: 'source', project_id: 'proj-1', title: 'Watcher' } as ChatInfo]
    const command = 'gh pr checks 17 --repo example/repo'
    const commitDraft = vi.fn().mockResolvedValue({ schedule: { id: 'saved' }, href: '/schedules/saved' })
    const wrapper = mount(NewScheduleForm, {
      props: { draft: { draftId: 'draft', workspace: 'work', fields: {
        prompt: 'Report when merged.', frequency: 'interval', interval_minutes: 5,
        command, chat_id: 'source',
      } }, commitDraft },
      global: { stubs: { ModelSelector: Stub } },
    })
    mounted.push(wrapper)
    expect(wrapper.get('pre code').text()).toBe(command)
    expect(wrapper.get('#nsf-target').attributes()).toHaveProperty('disabled')
    await wrapper.get('form').trigger('submit')
    expect(commitDraft).not.toHaveBeenCalled()
    await wrapper.get('.nsf-command-approve input').setValue(true)
    await wrapper.get('form').trigger('submit')
    expect(commitDraft).toHaveBeenCalledWith('draft', expect.objectContaining({
      command, approveCommand: true, webChatId: 'source', workspace: 'work',
    }))
  })
})
