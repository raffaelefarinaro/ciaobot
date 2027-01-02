// @vitest-environment jsdom

/** The project page's header is an open chat's: close, a title rail over the workspace's projects, pull to close. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import { resetRailState } from '../../composables/useTitleRail'

const askConfirm = vi.hoisted(() => vi.fn())
vi.mock('../../lib/confirm', () => ({ askConfirm }))

const push = vi.hoisted(() => vi.fn(async () => {}))
// The in-component guards, captured: a bare mount has no <router-view> for the
// router to call them from, so the tests call them the way a navigation would.
type Guard = (to: { params: Record<string, string> }) => Promise<boolean> | boolean
const guards = vi.hoisted(() => ({ leave: [] as Guard[], update: [] as Guard[] }))
vi.mock('vue-router', () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  onBeforeRouteLeave: (fn: Guard) => { guards.leave.push(fn) },
  onBeforeRouteUpdate: (fn: Guard) => { guards.update.push(fn) },
}))

function seed(count = 3) {
  const store = useProjectStore()
  const projects = [
    { project_id: 'general', name: 'General', is_auto: true, order: 9 },
    { project_id: 'kitchen', name: 'Kitchen', is_auto: false, order: 0, vault_folder: 'kitchen' },
    { project_id: 'garden', name: 'Garden', is_auto: false, order: 1 },
  ].slice(0, count).map(p => ({ workspace: 'personal', context: 'old context', created_at: '2026-08-01T00:00:00Z', ...p }))
  store.projects = projects as unknown as typeof store.projects
  store.chats = []
  store.workspaces = [{ name: 'personal', color: 'emerald' }] as unknown as typeof store.workspaces
  store.activeWorkspace = 'personal'
  store.projectStreaming = {}
  store.bootstrapped = true
  const taskStore = useTaskStore()
  taskStore.schedules = [] as unknown as typeof taskStore.schedules
  vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()
  vi.spyOn(taskStore, 'fetchModels').mockResolvedValue({ status: 'success', workspace: 'personal', generation: 0 })
  return store
}

async function mountView(projectId = 'kitchen', finish?: () => Promise<boolean>) {
  const { default: ProjectView } = await import('../ProjectView.vue')
  const wrapper = mount(ProjectView, {
    attachTo: document.body,
    props: { projectId },
    global: { stubs: {
      PaneHeader: { template: '<div class="pane-header"><slot name="title" /><slot name="actions" /></div>' },
      ...(finish ? { DictationField: { template: '<div><slot /><button type="button">Mic</button></div>', methods: { finish } } } : {}),
    } },
  })
  await flush()
  return wrapper
}

async function flush() {
  await nextTick()
  await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

describe('ProjectView header', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    askConfirm.mockReset()
    push.mockClear()
    guards.leave.length = 0
    guards.update.length = 0
    // Reduced motion: a keyboard step switches at once instead of after the slide.
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {} }))
  })
  afterEach(() => {
    resetRailState('project')
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('moves the tab marker and panel just once per selection and skips reduced motion', async () => {
    seed()
    const wrapper = await mountView()
    const panel = wrapper.get('[role="tabpanel"]').element
    const animate = vi.fn()
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
    Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate })
    try {
      await wrapper.get('[data-tab="chats"]').trigger('click')
      await nextTick()
      expect(animate).not.toHaveBeenCalled()
      vi.stubGlobal('matchMedia', () => ({ matches: false }))
      await wrapper.get('[data-tab="details"]').trigger('click')
      await nextTick()
      expect(animate.mock.contexts).toEqual([wrapper.get('[data-tab="details"] .tab-marker').element, panel])
      await wrapper.get('[data-tab="details"]').trigger('click')
      await nextTick()
      expect(animate).toHaveBeenCalledTimes(2)
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'animate', original)
      else Reflect.deleteProperty(Element.prototype, 'animate')
      wrapper.unmount()
    }
  })

  it('only reports a missing project after bootstrap, and keeps a known project visible', async () => {
    const store = seed()
    const projects = store.projects
    store.projects = []
    store.bootstrapped = false
    const wrapper = await mountView()
    const loading = wrapper.get('[role="status"] .project-grid')
    expect(loading.findAll('.project-tabs .sk-line')).toHaveLength(4)
    expect(loading.findAll('.project-section .chat-row')).toHaveLength(3)
    expect(wrapper.text()).not.toContain('Project not found.')
    store.projects = projects
    await nextTick()
    expect(wrapper.get('.project-heading h1').text()).toBe('Kitchen')
    store.bootstrapped = true
    await wrapper.setProps({ projectId: 'missing' })
    expect(wrapper.get('.empty-state').text()).toBe('Project not found.')
    wrapper.unmount()
  })

  it('has the shared close and a title rail over the projects in sidebar order', async () => {
    seed()
    const wrapper = await mountView()
    const close = wrapper.get('.close-btn')
    expect(close.attributes('aria-label')).toBe('Close project')
    expect(close.find('svg').exists()).toBe(true)
    const rail = wrapper.get('.title-rail')
    expect(rail.attributes('aria-label')).toBe('Projects in this workspace, 2 of 3')
    expect(wrapper.findAll('.title-rail-item').map(i => i.find('.title-rail-title').text())).toEqual(['General', 'Kitchen', 'Garden'])
    expect(wrapper.get('.title-rail-item[aria-current="page"]').text()).toContain('Kitchen')
    await close.trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('carries the code glyph after the title of a linked project, in the rail and in the plain title', async () => {
    const store = seed()
    const repo = { path: '/r/app', branch: 'main', dirty: false, missing: false }
    store.projects[1] = { ...store.projects[1], repo } as typeof store.projects[number]
    const wrapper = await mountView()
    const items = wrapper.findAll('.title-rail-item')
    expect(items.map(i => i.find('.code-mark').exists())).toEqual([false, true, false])
    expect(items[1].get('.code-mark').attributes('aria-hidden')).toBe('true')
    expect(items[1].attributes('aria-label')).toContain('Linked to a repository: app')
    wrapper.unmount()

    const lone = seed(1)
    lone.projects[0] = { ...lone.projects[0], repo } as typeof lone.projects[number]
    const plain = await mountView('general')
    const title = plain.get('.project-title')
    expect(title.get('.code-mark').attributes('aria-hidden')).toBe('true')
    expect(title.text()).toContain('Linked to a repository: app')
  })

  it('keeps the plain title for a lone project, and a double-click renames', async () => {
    seed(1)
    const wrapper = await mountView('general')
    expect(wrapper.find('.title-rail').exists()).toBe(false)
    await wrapper.get('.project-title').trigger('dblclick')
    expect(wrapper.find('input.title-input').exists()).toBe(true)
  })

  it('keeps mic focus inside the rename editor and saves the final name once', async () => {
    const store = seed(1)
    const update = vi.spyOn(store, 'updateProject').mockResolvedValue(undefined as never)
    let resolve!: (ok: boolean) => void
    const finish = vi.fn(() => new Promise<boolean>(done => { resolve = done }))
    const wrapper = await mountView('general', finish)
    await wrapper.get('.project-title').trigger('dblclick')
    const input = wrapper.get('input.title-input')
    await input.setValue('Partial')
    await input.trigger('focusout', { relatedTarget: wrapper.get('.name-editor button').element })
    expect(finish).not.toHaveBeenCalled()
    await input.trigger('keyup.enter')
    await input.trigger('focusout')
    expect(finish).toHaveBeenCalledTimes(1)
    expect(update).not.toHaveBeenCalled()
    await input.setValue('Final name')
    resolve(true)
    await flush()
    expect(update).toHaveBeenCalledExactlyOnceWith('general', { name: 'Final name' })
  })

  it('explains that a folder-only adopted project has no canonical note yet', async () => {
    const store = seed(1)
    store.projects[0] = {
      ...store.projects[0],
      vault_folder: 'garden-plan',
      vault_folder_only: true,
      vault_doc_path: '',
    } as typeof store.projects[number]

    const wrapper = await mountView('general')

    await wrapper.get('[data-tab="details"]').trigger('click')
    expect(wrapper.get('.context-hint').text()).toContain('Folder linked; add a note there')
    expect(wrapper.get('.rail-note').text()).toContain('no project note has been found yet')
  })

  it('renames from a double-click on the rail\'s title', async () => {
    seed()
    const wrapper = await mountView()
    await wrapper.get('.title-rail-item[aria-current="page"]').trigger('dblclick')
    expect((wrapper.get('input.title-input').element as HTMLInputElement).value).toBe('Kitchen')
    expect(wrapper.find('.title-rail').exists()).toBe(false)
  })

  it('Escape cancels the rename and claims the key, so the page stays open', async () => {
    const store = seed(1)
    const update = vi.spyOn(store, 'updateProject').mockResolvedValue(undefined as never)
    const wrapper = await mountView('general')
    await wrapper.get('.project-title').trigger('dblclick')
    await wrapper.get('input.title-input').setValue('General edited')

    const onWindowKeydown = vi.fn()
    window.addEventListener('keydown', onWindowKeydown)
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    wrapper.get('input.title-input').element.dispatchEvent(esc)
    window.removeEventListener('keydown', onWindowKeydown)
    await flush()

    expect(esc.defaultPrevented).toBe(true)
    expect(onWindowKeydown).not.toHaveBeenCalled()
    expect(wrapper.find('input.title-input').exists()).toBe(false)
    expect(wrapper.get('.project-title').text()).toBe('General')
    expect(update).not.toHaveBeenCalled()
  })

  it('steps to the neighbour with the previous / next chord', async () => {
    seed()
    const wrapper = await mountView()
    const vm = wrapper.vm as unknown as { selectAdjacent: (d: -1 | 1) => boolean }
    expect(vm.selectAdjacent(1)).toBe(true)
    await flush()
    expect(push).toHaveBeenCalledWith('/project/garden')
  })

  it('does not step while the name or the context is being edited, or with the actions menu open', async () => {
    seed()
    const wrapper = await mountView()
    const vm = wrapper.vm as unknown as { selectAdjacent: (d: -1 | 1) => boolean }

    await wrapper.get('[data-tab="details"]').trigger('click')
    await wrapper.findAll('button').find(b => b.text() === 'Edit')!.trigger('click')
    expect(vm.selectAdjacent(1)).toBe(false)
    await wrapper.findAll('button').find(b => b.text() === 'Cancel')!.trigger('click')

    await wrapper.get('[aria-label="Project actions"]').trigger('click')
    await flush()
    expect(vm.selectAdjacent(1)).toBe(false)
    expect(push).not.toHaveBeenCalled()
  })

  it('one route guard asks before any way off the project drops a context draft', async () => {
    seed()
    const wrapper = await mountView()
    expect(guards.leave).toHaveLength(1)
    expect(guards.update).toHaveLength(1)
    // No draft: nothing to ask.
    expect(await guards.leave[0]({ params: {} })).toBe(true)
    expect(askConfirm).not.toHaveBeenCalled()

    await wrapper.get('[data-tab="details"]').trigger('click')
    await wrapper.findAll('button').find(b => b.text() === 'Edit')!.trigger('click')
    await wrapper.get('textarea').setValue('a draft to keep')
    // Pull to close, × and Escape go Home (a leave); the rail and the sidebar
    // go to another project (an update). Refused, both keep the draft.
    askConfirm.mockResolvedValueOnce(false)
    expect(await guards.leave[0]({ params: {} })).toBe(false)
    askConfirm.mockResolvedValueOnce(false)
    expect(await guards.update[0]({ params: { projectId: 'garden' } })).toBe(false)
    await flush()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('a draft to keep')
    // The same project (a hash or query change) is not a way off it.
    expect(await guards.update[0]({ params: { projectId: 'kitchen' } })).toBe(true)
    expect(askConfirm).toHaveBeenCalledTimes(2)

    askConfirm.mockResolvedValueOnce(true)
    expect(await guards.update[0]({ params: { projectId: 'garden' } })).toBe(true)
    await flush()
    expect(wrapper.find('.project-context textarea').exists()).toBe(false)
  })

  it('keeps a hidden automation draft across refused navigation and blocks the rail shortcut', async () => {
    seed()
    const wrapper = await mountView()
    await wrapper.get('[data-tab="automations"]').trigger('click')
    await wrapper.get('.project-automations .text-action').trigger('click')
    await wrapper.get('#nsf-prompt').setValue('Keep this prompt')
    await wrapper.get('[data-tab="overview"]').trigger('click')
    expect(wrapper.vm.selectAdjacent(1)).toBe(false)
    askConfirm.mockResolvedValue(false)
    expect(await guards.leave[0]({ params: {} })).toBe(false)
    expect(await guards.update[0]({ params: { projectId: 'garden' } })).toBe(false)
    await wrapper.get('[data-tab="automations"]').trigger('click')
    expect(wrapper.get<HTMLTextAreaElement>('#nsf-prompt').element.value).toBe('Keep this prompt')
    askConfirm.mockResolvedValueOnce(true)
    expect(await guards.leave[0]({ params: {} })).toBe(true)
    expect(askConfirm).toHaveBeenCalledTimes(3)
    wrapper.unmount()
  })

  it('asks once before changing workspace and retains the target, model and context on refusal', async () => {
    const store = seed()
    store.workspaceRegistryStatus = 'ready'
    store.projects.push({ ...store.projects[0], project_id: 'work-general', workspace: 'work' })
    const wrapper = await mountView()
    await wrapper.get('[data-tab="details"]').trigger('click')
    await wrapper.get('.project-context button').trigger('click')
    await wrapper.get('.project-context textarea').setValue('Keep this context')
    await wrapper.get('[data-tab="automations"]').trigger('click')
    await wrapper.get('.project-automations .text-action').trigger('click')
    const picker = wrapper.getComponent({ name: 'ModelSelector' })
    picker.vm.$emit('select', 'chosen-model', 'opencode')
    await nextTick()
    expect(picker.props('modelValue')).toBe('chosen-model')
    askConfirm.mockResolvedValueOnce(false)
    expect(await store.switchWorkspace('work', { transition: false })).toBe(false)
    expect(store.activeWorkspace).toBe('personal')
    expect(wrapper.get<HTMLSelectElement>('#nsf-target').element.value).toBe('proj:kitchen')
    expect(picker.props('modelValue')).toBe('chosen-model')
    expect(wrapper.get<HTMLTextAreaElement>('.project-context textarea').element.value).toBe('Keep this context')
    askConfirm.mockResolvedValueOnce(true)
    expect(await store.switchWorkspace('work', { transition: false })).toBe(true)
    expect(await guards.leave[0]({ params: {} })).toBe(true)
    expect(askConfirm).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('blocks navigation and workspace changes until automation creation finishes', async () => {
    const store = seed()
    let finish!: () => void
    const create = vi.spyOn(useTaskStore(), 'createSchedule').mockImplementation(() =>
      new Promise(resolve => { finish = () => resolve(undefined as never) }))
    const wrapper = await mountView()
    await wrapper.get('[data-tab="automations"]').trigger('click')
    await wrapper.get('.project-automations .text-action').trigger('click')
    await wrapper.get('#nsf-prompt').setValue('Check supplies')
    await wrapper.get('#nsf-frequency').setValue('manual')
    await wrapper.get('.new-form').trigger('submit')
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ webProjectId: 'kitchen' }))
    expect(await guards.leave[0]({ params: {} })).toBe(false)
    expect(await store.switchWorkspace('work', { transition: false })).toBe(false)
    finish()
    await flush()
    expect(await guards.leave[0]({ params: {} })).toBe(true)
    expect(askConfirm).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the local context when a catalog refresh replaces the project record', async () => {
    const store = seed()
    const wrapper = await mountView()
    await wrapper.get('[data-tab="details"]').trigger('click')
    await wrapper.get('.project-context button').trigger('click')
    await wrapper.get('.project-context textarea').setValue('Local draft')
    for (const context of ['old context', 'Updated elsewhere']) {
      store.projects[1] = { ...store.projects[1], context }
      await nextTick()
      expect(wrapper.get<HTMLTextAreaElement>('.project-context textarea').element.value).toBe('Local draft')
    }
    wrapper.unmount()
  })

  it('completes the project the sheet was opened on, and a project switch closes the sheet', async () => {
    const store = seed()
    const complete = vi.spyOn(store, 'completeProject').mockResolvedValue(undefined as never)
    const apiModule = await import('../../lib/api')
    vi.spyOn(apiModule.api, 'get').mockResolvedValue({ tasks: [] })
    const wrapper = await mountView('kitchen')
    await wrapper.findAll('button').find(b => b.text() === 'Complete')!.trigger('click')
    await flush()
    expect(wrapper.find('.closure-form').exists()).toBe(true)
    // Back, or a rail step, while the sheet is up.
    await wrapper.setProps({ projectId: 'garden' })
    await flush()
    expect(wrapper.find('.closure-form').exists()).toBe(false)

    await wrapper.setProps({ projectId: 'kitchen' })
    await flush()
    await wrapper.findAll('button').find(b => b.text() === 'Complete')!.trigger('click')
    await flush()
    await wrapper.get('.closure-form').trigger('submit')
    await flush()
    expect(complete).toHaveBeenCalledWith('kitchen', expect.anything())
  })

  it('passes a pull on the title up for pull to close', async () => {
    seed()
    const wrapper = await mountView()
    const { default: TitleRail } = await import('../TitleRail.vue')
    wrapper.findComponent(TitleRail).vm.$emit('pull', 80)
    wrapper.findComponent(TitleRail).vm.$emit('pullEnd', 140, 0.2)
    expect(wrapper.emitted('pull')).toEqual([[80]])
    expect(wrapper.emitted('pull-end')).toEqual([[140, 0.2]])
  })

  it('renders inline and compact variants of New chat and Complete', async () => {
    seed()
    const wrapper = await mountView()
    // Both states are in the DOM; the pane-width rules choose which is visible.
    expect(wrapper.get('.project-new-chat').classes()).toContain('project-action-inline')
    expect(wrapper.findAll('button').find(b => b.text() === 'Complete')!.classes()).toContain('project-action-inline')
    await wrapper.get('[aria-label="Project actions"]').trigger('click')
    await flush()
    const items = wrapper.findAll('[role="menuitem"]')
    expect(items.map(i => i.text())).toEqual(['New chat', 'Complete', 'Delete project'])
    expect(items.map(i => i.classes().includes('project-action-compact'))).toEqual([true, true, false])
  })

  it('shows the ⋯ menu of an auto project only where the header folds', async () => {
    seed()
    const wrapper = await mountView('general')
    expect(wrapper.get('.project-actions').classes()).toContain('project-action-compact')
    expect(wrapper.find('.close-btn').attributes('aria-label')).toBe('Close project')
  })
})
