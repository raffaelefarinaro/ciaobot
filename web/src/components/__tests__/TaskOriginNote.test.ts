// @vitest-environment jsdom

/**
 * The delegated chat's origin note: the task it works on, the agent's state in
 * words, and the Approve Done that completes a reviewed result from the chat.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import TaskOriginNote from '../TaskOriginNote.vue'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import type { ChatInfo, Task } from '../../lib/types'

const apiGet = vi.hoisted(() => vi.fn())
const apiPost = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api', () => ({ api: { get: apiGet, post: apiPost } }))
const askConfirm = vi.hoisted(() => vi.fn())
vi.mock('../../lib/confirm', () => ({ askConfirm }))
const openTask = vi.hoisted(() => vi.fn())
vi.mock('../../stores/itemPeek', () => ({ useItemPeekStore: () => ({ openTask }) }))

const RouterLinkStub = defineComponent({
  name: 'RouterLink',
  props: { to: { type: [String, Object], required: true } },
  setup(props, { slots }) {
    return () => h('a', { 'data-to': JSON.stringify(props.to), href: '#' }, slots.default?.())
  },
})

const REVISION = 'a'.repeat(64)

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'ship',
    title: 'Ship the board',
    status: 'in_progress',
    project_id: '',
    due: '',
    assignee: 'agent',
    chat_id: 'chat-1',
    attempt_id: 'att-1',
    linked_chats: [],
    created_at: '',
    updated_at: '',
    revision: REVISION,
    relative_path: 'Tasks/ship.md',
    attempt_state: 'running',
    attempt_outcome: '',
    attempt_summary: '',
    attempt_detail: '',
    live_attempt_id: 'att-1',
    completed_at: null,
    has_resolution: false,
    ...overrides,
  }
}

const CHAT: Pick<ChatInfo, 'chat_id' | 'helper'> = {
  chat_id: 'chat-1',
  helper: { kind: 'task_delegation', task_id: 'ship', task_revision: REVISION, attempt_id: 'att-1' },
}

function mountNote(tasks: Task[], chat = CHAT) {
  const signals = useTaskSignalsStore()
  signals.tasks = tasks
  signals.loadedWorkspace = 'personal'
  return mount(TaskOriginNote, {
    props: { chat },
    global: { stubs: { RouterLink: RouterLinkStub } },
  })
}

/**
 * The focus tests need a real document: focus only exists on an element that
 * is attached to one. Every mount is registered for cleanup, so a test that
 * fails on an assertion cannot leave its tree behind for the next one.
 */
const cleanups: Array<() => void> = []

function mountAttached(tasks: Task[]) {
  const signals = useTaskSignalsStore()
  signals.tasks = tasks
  signals.loadedWorkspace = 'personal'
  const wrapper = mount(TaskOriginNote, {
    props: { chat: CHAT },
    attachTo: document.body,
    global: { stubs: { RouterLink: RouterLinkStub } },
  })
  cleanups.push(() => wrapper.unmount())
  return wrapper
}

describe('TaskOriginNote', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    apiGet.mockReset()
    apiPost.mockReset()
    askConfirm.mockReset()
    askConfirm.mockResolvedValue(true)
    apiGet.mockResolvedValue({ workspace: 'personal', tasks: [] })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    for (const cleanup of cleanups.splice(0)) cleanup()
    vi.unstubAllGlobals()
  })

  it('names the task, links to its editor, and says the agent is running', async () => {
    const wrapper = mountNote([task()])
    expect(wrapper.get('.task-origin-title').text()).toContain('Ship the board')
    expect(wrapper.get('.task-origin-detail').text()).toBe('Delegated task · Running')
    const link = wrapper.get('a')
    expect(link.classes()).toContain('cd-row')
    expect(link.attributes('href')).toBe('/tasks/ship')
    await link.trigger('click')
    expect(openTask).toHaveBeenCalledWith('ship')
    expect(wrapper.get('.task-origin-status').text()).toBe('Running')
    // The user can always override: detaching stops the turn.
    expect(wrapper.get('button').text()).toBe('Mark done…')
  })

  it('says the agent needs input, and still lets the user mark it done', () => {
    const wrapper = mountNote([task({ status: 'in_progress', attempt_state: 'needs_you', attempt_outcome: 'needs_input' })])
    expect(wrapper.get('.task-origin-status').text()).toBe('Needs input')
    expect(wrapper.get('button').text()).toBe('Mark done…')
  })

  it('Mark done overrides the attempt: detaches, completes, then hands the archive back, with no modal', async () => {
    const wrapper = mountNote([task({ attempt_state: 'needs_you', attempt_detail: 'the turn ended without a report from the agent' })])
    const NEXT = 'b'.repeat(64)
    apiPost.mockImplementation((url: string) => Promise.resolve(
      url.endsWith('/detach') ? { task: { revision: NEXT } } : { task: { status: 'done' } },
    ))
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    await wrapper.findAll('button').find((b) => b.text() === 'Mark done and archive')!.trigger('click')
    await flushPromises()

    expect(askConfirm).not.toHaveBeenCalled()
    expect(apiPost.mock.calls.map((c) => c[0])).toEqual([
      '/api/tasks/ship/attempt/att-1/detach',
      '/api/tasks/ship/complete',
    ])
    expect(apiPost.mock.calls[1]![1]).toEqual({ workspace: 'personal', expected_revision: NEXT, resolution: '' })
    expect(wrapper.emitted('marked-done')).toHaveLength(1)
  })

  it('Cancel in the form closes it and writes nothing', async () => {
    const wrapper = mountNote([task({ attempt_state: 'interrupted', live_attempt_id: '' })])
    await wrapper.get('button').trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text() === 'Cancel')!.trigger('click')
    await flushPromises()
    expect(askConfirm).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()
    expect(wrapper.find('textarea.task-origin-note').exists()).toBe(false)
    expect(wrapper.emitted('marked-done')).toBeUndefined()
  })

  it('offers Approve Done for a result waiting on review, at the revision read', async () => {
    const reviewed = task({ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' })
    const wrapper = mountNote([reviewed])
    expect(wrapper.get('.task-origin-status').text()).toBe('Agent says done')
    const button = wrapper.get('button')
    expect(button.text()).toBe('Approve Done')
    expect(button.classes()).toContain('btn-small')
    expect(button.classes()).toContain('btn-primary')

    apiPost.mockResolvedValue({ task: { ...reviewed, status: 'done' } })
    apiGet.mockResolvedValue({ workspace: 'personal', tasks: [{ ...reviewed, status: 'done', live_attempt_id: '' }] })
    await button.trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text() === 'Approve Done')!.trigger('click')
    await flushPromises()

    expect(apiPost).toHaveBeenCalledWith('/api/tasks/ship/complete', { workspace: 'personal', expected_revision: REVISION, resolution: '' })
    expect(apiGet).toHaveBeenCalledWith('/api/tasks?workspace=personal')
    expect(wrapper.find('button').exists()).toBe(false)
    expect(wrapper.get('.task-origin-status').text()).toBe('Done')
  })

  it('sends the typed note as typed, trimmed', async () => {
    const reviewed = task({ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' })
    const wrapper = mountNote([reviewed])
    apiPost.mockResolvedValue({ task: { ...reviewed, status: 'done' } })
    apiGet.mockResolvedValue({ workspace: 'personal', tasks: [{ ...reviewed, status: 'done', live_attempt_id: '' }] })
    await wrapper.get('button').trigger('click')
    await flushPromises()
    await wrapper.get('textarea.task-origin-note').setValue('  Merged  ')
    await wrapper.findAll('button').find((b) => b.text() === 'Approve Done')!.trigger('click')
    await flushPromises()

    expect(apiPost).toHaveBeenCalledWith('/api/tasks/ship/complete', { workspace: 'personal', expected_revision: REVISION, resolution: 'Merged' })
  })

  it('keeps a dictated completion note pending until approval', async () => {
    const postMessage = vi.fn()
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
    const reviewed = task({ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' })
    const wrapper = mountAttached([reviewed])
    apiPost.mockResolvedValue({ task: { ...reviewed, status: 'done' } })
    await wrapper.get('button').trigger('click')
    await vi.dynamicImportSettled()
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const { id } = postMessage.mock.calls.find(([m]) => m.op === 'listen')![0]
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'partial', text: 'Review' } }))
    await flushPromises()
    const approve = wrapper.get('.task-origin-actions .btn-primary')
    expect(approve.attributes('disabled')).toBeDefined()
    await approve.trigger('click')
    expect(apiPost).not.toHaveBeenCalled()
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'Reviewed' } }))
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    await Promise.all([approve.trigger('click'), approve.trigger('click')])
    await flushPromises()
    expect(apiPost).toHaveBeenCalledTimes(1)
    expect(apiPost).toHaveBeenCalledWith('/api/tasks/ship/complete', expect.objectContaining({ resolution: 'Reviewed' }))
  })

  it('offers one completion action and Cancel, and the note is optional', async () => {
    const wrapper = mountNote([task()])
    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(wrapper.findAll('.task-origin-actions button').map(b => b.text())).toEqual(['Mark done and archive', 'Cancel'])
    expect(wrapper.text()).not.toContain('Complete without note')
    const noteLabel = wrapper.get('label.task-origin-note-label')
    expect(noteLabel.attributes('for')).toBe(wrapper.get('textarea.task-origin-note').attributes('id'))
    expect(noteLabel.text()).toBe('Anything worth remembering? (optional)')
    // A blank note is allowed: the action is never held back by the field.
    expect((wrapper.get('.task-origin-actions .btn-primary').element as HTMLButtonElement).disabled).toBe(false)
  })

  it('the submit carries no stray margin', async () => {
    const wrapper = mountNote([task()])
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.get('.task-origin-actions .btn-primary').classes()).not.toContain('task-origin-approve')
  })

  it('the form states the consequence', async () => {
    const wrapper = mountNote([task()])
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.get('.task-origin-conseq').text()).toContain('archives this chat')
  })

  it('moves focus into the note field when the prompt opens', async () => {
    // Attached to the document, so focus is real: the button that opened the
    // prompt leaves the DOM, and the keyboard must land in the field.
    const wrapper = mountAttached([task()])
    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(wrapper.get('textarea.task-origin-note').element)
  })

  it('gives the keyboard back to the button that opened the prompt when Cancel closes it', async () => {
    const wrapper = mountAttached([task()])
    await wrapper.get('button').trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text() === 'Cancel')!.trigger('click')
    await flushPromises()

    // The prompt is gone, so its only button is the one that opened it.
    const opener = wrapper.get('button')
    expect(opener.text()).toBe('Mark done…')
    expect(document.activeElement).toBe(opener.element)
  })

  it('puts focus back on the note after a refused save', async () => {
    const reviewed = task({ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' })
    // The save is held open, so the refusal lands while the test watches.
    let refuse: (reason: unknown) => void = () => {}
    apiPost.mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject }))
    apiGet.mockResolvedValue({ workspace: 'personal', tasks: [{ ...reviewed, revision: 'b'.repeat(64) }] })
    const wrapper = mountAttached([reviewed])
    await wrapper.get('button').trigger('click')
    await flushPromises()
    await wrapper.get('textarea.task-origin-note').setValue('Done')
    await wrapper.findAll('button').find((b) => b.text() === 'Approve Done')!.trigger('click')
    await flushPromises()

    // jsdom keeps the focus on a disabled field, as Chromium does, so the
    // refusal would find the field still focused and the assertion would
    // pass by accident; take it away by hand — the link is the next stop.
    wrapper.get('a').element.focus()
    expect(document.activeElement).not.toBe(wrapper.get('textarea.task-origin-note').element)

    refuse(Object.assign(new Error('conflict'), { status: 409 }))
    await flushPromises()

    // The prompt stays open with the draft and the error, and the keyboard is
    // back in the field.
    expect(wrapper.get('[role="alert"]').text()).toBe('This task changed since it was read. Check it and approve again.')
    expect((wrapper.get('textarea.task-origin-note').element as HTMLTextAreaElement).value).toBe('Done')
    expect(document.activeElement).toBe(wrapper.get('textarea.task-origin-note').element)
  })

  it('answers a stale-revision refusal with a short line and a reload', async () => {
    const reviewed = task({ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' })
    const wrapper = mountNote([reviewed])
    apiPost.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409 }))
    apiGet.mockResolvedValue({ workspace: 'personal', tasks: [{ ...reviewed, revision: 'b'.repeat(64) }] })
    await wrapper.get('button').trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text() === 'Approve Done')!.trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toBe('This task changed since it was read. Check it and approve again.')
    expect(apiGet).toHaveBeenCalledWith('/api/tasks?workspace=personal')
    // Still reviewable at the newer revision.
    expect(wrapper.get('button').text()).toBe('Approve Done')
  })

  it('offers no Approve when a newer attempt holds the task', () => {
    const wrapper = mountNote([task({
      status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done',
      attempt_id: 'att-2', live_attempt_id: 'att-2', chat_id: 'chat-2',
    })])
    expect(wrapper.get('.task-origin-status').text()).toBe('A newer attempt holds this task')
    expect(wrapper.find('button').exists()).toBe(false)
  })

  it('reads Done for an approved task', () => {
    const wrapper = mountNote([task({ status: 'done', attempt_state: 'ready_for_review', attempt_id: '', live_attempt_id: '' })])
    expect(wrapper.get('.task-origin-status').text()).toBe('Done')
    expect(wrapper.get('.task-origin-status').classes()).toContain('done')
    expect(wrapper.find('button').exists()).toBe(false)
  })

  it('indents the closure controls under the task row', () => {
    const wrapper = mountNote([task()])
    const controls = wrapper.get('.task-origin-controls')
    expect(controls.text()).toContain('Mark done…')
    expect(wrapper.get('a.task-origin-link').element.nextElementSibling).toBe(controls.element)
    expect(wrapper.text()).not.toContain('open on board')
  })

  it('a modified click on the task link leaves it to the browser', async () => {
    openTask.mockClear()
    const wrapper = mountNote([task()])
    await wrapper.get('a').trigger('click', { ctrlKey: true })
    expect(openTask).not.toHaveBeenCalled()
  })

  it('falls back to the stamp alone when the store does not hold the task', () => {
    const wrapper = mountNote([])
    expect(wrapper.get('.task-origin-title').text()).toContain('A task on the board')
    expect(wrapper.get('a').attributes('href')).toBe('/tasks/ship')
    expect(wrapper.find('.task-origin-status').exists()).toBe(false)
  })

  it('renders nothing for an ordinary chat', () => {
    const wrapper = mountNote([task({ chat_id: 'other' })], { chat_id: 'chat-1' })
    expect(wrapper.find('.task-origin').exists()).toBe(false)
  })

  it('shows delegation and review in an existing chat as the board updates, before chat metadata catches up', async () => {
    const wrapper = mountNote([], { chat_id: 'chat-1' })
    const signals = useTaskSignalsStore()
    signals.tasks = [task({ attempt_state: 'needs_you' })]
    await nextTick()
    expect(wrapper.get('.task-origin-detail').text()).toBe('Delegated task · Needs you')
    signals.tasks = [task({ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' })]
    await nextTick()
    expect(wrapper.findAll('.task-origin-title')).toHaveLength(1)
    expect(wrapper.get('button').text()).toBe('Approve Done')
    expect(apiPost).not.toHaveBeenCalled()
    await wrapper.get('button').trigger('click')
    expect(wrapper.get('.task-origin-conseq').text()).toContain('keeps this chat open')
  })

  it('completes a task in an existing chat without asking the parent to archive it', async () => {
    const wrapper = mountNote([task({ attempt_state: 'needs_you' })], {
      chat_id: 'chat-1',
      helper: { kind: 'task_delegation', task_id: 'ship', task_revision: REVISION, attempt_id: 'att-1', existing_chat: true },
    })
    apiPost.mockResolvedValue({ task: { revision: REVISION } })
    expect(wrapper.get('button').attributes('aria-label')).toBe('Mark Ship the board done')
    await wrapper.get('button').trigger('click')
    expect(wrapper.get('.task-origin-conseq').text()).toContain('keeps this chat open')
    await wrapper.get('.btn-primary').trigger('click')
    await flushPromises()
    expect(apiPost.mock.calls.map(call => call[0])).toEqual([
      '/api/tasks/ship/attempt/att-1/detach', '/api/tasks/ship/complete',
    ])
    expect(wrapper.emitted('marked-done')).toBeUndefined()
  })

  it('names a task the chat is linked to, and opens its peek', async () => {
    const wrapper = mountNote(
      [task({ id: 'linked', title: 'Write the spec', chat_id: '', linked_chats: ['chat-1'] })],
      { chat_id: 'chat-1' },
    )
    expect(wrapper.get('.task-origin-detail').text()).toBe('Linked task')
    expect(wrapper.get('.task-origin-title').text()).toContain('Write the spec')
    const link = wrapper.get('a')
    expect(link.attributes('href')).toBe('/tasks/linked')
    await link.trigger('click')
    expect(openTask).toHaveBeenCalledWith('linked')
  })

  it('offers no state and no completion for a linked task', () => {
    for (const attempt of [
      { status: 'in_progress' as const, attempt_state: 'running' as const },
      { status: 'in_review' as const, attempt_state: 'ready_for_review' as const },
      { status: 'in_progress' as const, attempt_state: 'needs_you' as const },
    ]) {
      const wrapper = mountNote(
        [task({ id: 'linked', title: 'Write the spec', chat_id: '', linked_chats: ['chat-1'], ...attempt })],
        { chat_id: 'chat-1' },
      )
      // The link is a relation, not a delegation: the task's own state and its
      // completion are none of this chat's business.
      expect(wrapper.get('.task-origin-title').text()).toContain('Write the spec')
      expect(wrapper.find('.task-origin-status').exists()).toBe(false)
      expect(wrapper.find('button').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('Approve')
    }
  })

  it('shows every linked task, in a stable order', () => {
    const wrapper = mountNote(
      [
        task({ id: 'zulu', title: 'Zulu', chat_id: '', linked_chats: ['chat-1'] }),
        task({ id: 'alpha', title: 'Alpha', chat_id: '', linked_chats: ['chat-1'] }),
      ],
      { chat_id: 'chat-1' },
    )
    expect(wrapper.findAll('.task-origin-title').map(t => t.text().replace(' · open on board', ''))).toEqual(['Alpha', 'Zulu'])
  })

  it('leaves a modified click on a linked task to the browser', async () => {
    openTask.mockClear()
    const wrapper = mountNote(
      [task({ id: 'linked', title: 'Write the spec', chat_id: '', linked_chats: ['chat-1'] })],
      { chat_id: 'chat-1' },
    )
    await wrapper.get('a').trigger('click', { ctrlKey: true })
    expect(openTask).not.toHaveBeenCalled()
  })

  it('drops the row when the link is removed', async () => {
    const wrapper = mountNote(
      [task({ id: 'linked', title: 'Write the spec', chat_id: '', linked_chats: ['chat-1'] })],
      { chat_id: 'chat-1' },
    )
    expect(wrapper.findAll('.task-origin-line')).toHaveLength(1)

    useTaskSignalsStore().tasks = [task({ id: 'linked', title: 'Write the spec', chat_id: '', linked_chats: [] })]
    await nextTick()
    expect(wrapper.find('.task-origin').exists()).toBe(false)
  })

  it('does not repeat a task the chat is both delegated to and linked to', () => {
    const wrapper = mountNote([task({ id: 'ship', chat_id: 'chat-1', linked_chats: ['chat-1'] })])
    expect(wrapper.get('.task-origin-title').text()).toContain('Ship the board')
    expect(wrapper.text()).not.toContain('Linked task')
    expect(wrapper.findAll('.task-origin-title')).toHaveLength(1)
  })

  it('still names a linked task when the chat works on another one', () => {
    const wrapper = mountNote([
      task({ id: 'ship', chat_id: 'chat-1', linked_chats: [] }),
      task({ id: 'other', title: 'Write the spec', chat_id: '', linked_chats: ['chat-1'] }),
    ])
    const titles = wrapper.findAll('.task-origin-title').map(t => t.text())
    expect(titles[0]).toContain('Ship the board')
    expect(titles[1]).toContain('Write the spec')
  })
})
