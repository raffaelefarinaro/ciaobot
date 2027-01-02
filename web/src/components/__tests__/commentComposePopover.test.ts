// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick } from 'vue'
import { useCommentDraftAnchor } from '../../composables/useCommentDraftAnchor'
import CommentComposePopover from '../CommentComposePopover.vue'
import { useProjectStore } from '../../stores/projects'
import type { WorkspaceInfo } from '../../lib/types'

const FULL_HEIGHT = 932
const KEYBOARD_HEIGHT = 596

type FakeViewport = EventTarget & { height: number; width: number }

/** One shared fake so listeners installed by an earlier mount keep working. */
const vv = new EventTarget() as FakeViewport
vv.height = FULL_HEIGHT
vv.width = 430
Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true })

function setViewportHeight(height: number): void {
  vv.height = height
  vv.dispatchEvent(new Event('resize'))
}

// These mount into document.body via Teleport, so a test that throws before its
// unmount would leave a second .compose behind and fail the next one for the
// wrong reason.
enableAutoUnmount(afterEach)

function composeTop(): number {
  const el = document.body.querySelector('.compose') as HTMLElement
  return parseFloat(el.style.top)
}

function mountCompose(props: { anchor?: { top: number; left: number } | null; modelValue?: string; images?: string[]; imageNames?: string[]; inline?: boolean } = {}) {
  return mount(CommentComposePopover, {
    props: {
      anchor: props.anchor === undefined ? { top: 40, left: 80 } : props.anchor,
      modelValue: props.modelValue ?? '',
      images: props.images ?? [],
      imageNames: props.imageNames,
      chatId: 'chat',
      inline: props.inline ?? false,
    },
    attachTo: document.body,
  })
}

function workspace(name: string, color?: string): WorkspaceInfo {
  return { name, vault_root: '', default_provider: 'claude', ...(color ? { color } : {}) }
}

function composeEl(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('.compose')
}

describe('CommentComposePopover', () => {
  it('consumes a file drop, blocks shortcut save and ignores cancelled results', async () => {
    let finish!: (refs: string[]) => void
    const upload = new Promise<string[]>(resolve => { finish = resolve })
    const spy = vi.spyOn(useProjectStore(), 'uploadImageRefs').mockReturnValue(upload)
    const wrapper = mountCompose({ inline: true, modelValue: 'draft' })
    const file = new File(['img'], 'example.png', { type: 'image/png' })
    const box = wrapper.get('.compose')
    const dataTransfer = { files: [file], types: ['Files'] }
    await box.trigger('dragover', { dataTransfer })
    expect(box.text()).toContain('Drop images here')
    await box.trigger('drop', { dataTransfer })
    expect(spy).toHaveBeenCalledWith('chat', [file])
    expect(box.text()).toContain('Uploading…')
    await box.trigger('keydown', { key: 'Enter', metaKey: true })
    expect(wrapper.emitted('save')).toBeUndefined()
    await box.trigger('keydown', { key: 'Escape' })
    finish(['ref'])
    await flushPromises()
    expect(wrapper.emitted('update:images')).toBeUndefined()
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('retries only a failed paste and keeps plain paste native', async () => {
    const spy = vi.spyOn(useProjectStore(), 'uploadImageRefs')
      .mockResolvedValueOnce([]).mockResolvedValueOnce(['ref'])
    const wrapper = mountCompose({ inline: true, modelValue: 'a b' })
    await nextTick()
    const input = wrapper.get('textarea')
    input.element.setSelectionRange(1, 1)
    await input.trigger('paste', { clipboardData: { files: [] } })
    expect(spy).not.toHaveBeenCalled()
    const file = new File(['img'], 'example.png', { type: 'image/png' })
    await input.trigger('paste', { clipboardData: { files: [file] } })
    await flushPromises()
    expect(wrapper.text()).toContain('Upload failed: example.png')
    await wrapper.get('.compose-failure button').trigger('click')
    await flushPromises()
    expect(spy).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('update:images')).toEqual([[['ref']]])
    expect(wrapper.emitted('update:modelValue')).toEqual([['a [image: example.png] b']])
  })

  it('removes the reference with its thumbnail or a partial text deletion', async () => {
    for (const removeButton of [true, false]) {
      const wrapper = mountCompose({ inline: true, modelValue: 'a[image: x.png]b', images: ['legacy', 'ref'], imageNames: ['', 'x.png'] })
      if (removeButton) await wrapper.get('[aria-label="Remove x.png"]').trigger('click')
      else {
        const input = wrapper.get('textarea')
        input.element.setRangeText('', 14, 15, 'start')
        await input.trigger('input')
      }
      expect(wrapper.emitted('update:images')).toEqual([[['legacy']]])
      expect(wrapper.emitted('update:modelValue')).toEqual([['ab']])
      wrapper.unmount()
    }
  })
  beforeEach(() => {
    setViewportHeight(FULL_HEIGHT)
    vi.unstubAllGlobals()
    // The popover reads the active workspace to colour itself, so every mount
    // needs a store. A fresh one per test keeps the workspace assertions below
    // independent of whatever the previous test left behind.
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('follows the last painted line after the selection reflows', () => {
    const scope = effectScope()
    const { draftAnchor, followSelection } = scope.run(useCommentDraftAnchor)!
    const pane = document.body.appendChild(document.createElement('div'))
    try {
      pane.textContent = 'selected'
      const range = document.createRange()
      range.selectNodeContents(pane)
      followSelection({ top: 140, left: 60 }, range, pane)
      pane.innerHTML = '<span class="comment-highlight" data-comment-id="__draft__">selected</span>'
      Object.defineProperty(pane.firstChild, 'getClientRects', {
        value: () => [new DOMRect(10, 150, 90, 20), new DOMRect(10, 170, 40, 20)],
      })
      pane.scrollTop = 25
      pane.dispatchEvent(new Event('scroll'))
      expect(draftAnchor.value).toEqual({ top: 192, left: 56 })
    } finally {
      scope.stop()
      pane.remove()
    }
  })

  it('follows nested scrolling after highlighting, clamps and returns without moving the caret', async () => {
    const scope = effectScope()
    const { draftAnchor, followSelection } = scope.run(useCommentDraftAnchor)!
    const pane = document.body.appendChild(document.createElement('div'))
    try {
      const code = pane.appendChild(document.createElement('pre'))
      code.textContent = 'selected'
      const range = document.createRange()
      range.selectNodeContents(code)
      followSelection({ top: 180, left: 60 }, range)
      code.innerHTML = '<mark>selected</mark>'
      mountCompose({ anchor: draftAnchor.value, modelValue: 'keep this' })
      await nextTick()
      const field = composeEl()!.querySelector('textarea')!
      field.setSelectionRange(2, 4)
      pane.scrollTop = 300
      pane.dispatchEvent(new Event('scroll'))
      await nextTick()
      expect(composeTop()).toBe(8)
      code.scrollLeft = 20
      code.dispatchEvent(new Event('scroll'))
      pane.scrollTop = 40
      pane.dispatchEvent(new Event('scroll'))
      await nextTick()
      expect(composeTop()).toBe(140)
      expect(composeEl()!.style.left).toBe('40px')
      expect(document.activeElement).toBe(field)
      expect(field.value).toBe('keep this')
      expect([field.selectionStart, field.selectionEnd]).toEqual([2, 4])
      scope.stop()
      pane.scrollTop = 0
      pane.dispatchEvent(new Event('scroll'))
      expect(draftAnchor.value?.top).toBe(140)
    } finally {
      scope.stop()
      pane.remove()
    }
  })

  it('renders without a selection quote', async () => {
    const wrapper = mountCompose({ modelValue: 'I did, close' })
    await nextTick()

    expect(document.body.textContent).toContain('Add comment')
    expect(document.body.textContent).toContain('Cancel')
    expect(document.body.textContent).not.toMatch(/^"/)
    expect(document.body.querySelector('.compose-input')).not.toBeNull()
    expect(document.querySelector('.compose .dictate')).toBeNull()
    wrapper.unmount()
  })

  it('dictates into the selected text and waits for final speech before adding a comment', async () => {
    vi.stubGlobal('ciaoBackgroundVoice', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    const postMessage = vi.fn()
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
    const wrapper = mountCompose({ modelValue: 'Explain this', images: ['shot.png'] })
    await vi.waitFor(() => expect(composeEl()?.querySelector('[aria-label="Dictate"]')).toBeTruthy())
    const input = composeEl()!.querySelector('textarea')!
    input.setSelectionRange(8, 12)
    composeEl()!.querySelector<HTMLButtonElement>('[aria-label="Dictate"]')!.click()
    const { id } = postMessage.mock.calls.find(([m]) => m.op === 'listen')![0]
    const speech = (type: string, text: string) => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
    speech('preparing', '')
    await nextTick()
    expect(composeEl()!.querySelector('.dictation-preparing')?.textContent).toBe('Preparing dictation…')
    expect(composeEl()!.querySelector<HTMLButtonElement>('.primary')!.disabled).toBe(true)
    expect(composeEl()!.querySelector('.waves, .speech-caret')).toBeNull()
    speech('recording', '')
    speech('partial', 'why')
    await nextTick()
    expect(input.value).toBe('Explain this')
    expect(document.activeElement).toBe(input)
    expect(composeEl()!.querySelector('.compose-thumb')).toBeTruthy()
    expect(composeEl()!.querySelector('.live-ink')?.textContent).toBe(input.value)
    expect(composeEl()!.querySelector('.live-ink > span')?.textContent).toBe('Explain this')
    expect(composeEl()!.querySelector('.speech-caret')).toBeTruthy()
    expect(composeEl()!.querySelector('[title="Cancel dictation"]')).toBeTruthy()
    const wave = () => composeEl()!.querySelector('.waves .mic:nth-child(13)')?.getAttribute('d')
    const quiet = wave()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'level', mic: 1 } }))
    await nextTick()
    expect(wave()).not.toBe(quiet)
    speech('paused', '')
    await nextTick()
    expect(composeEl()!.querySelector('.waves, .speech-caret, .recording')).toBeNull()
    expect(composeEl()!.querySelector('[aria-label="Resume"]')).toBeTruthy()
    expect(composeEl()!.querySelector('[aria-label="Stop dictation"]')).toBeTruthy()
    speech('resumed', '')
    await nextTick()
    expect(composeEl()!.querySelector('.speech-caret')).toBeTruthy()
    expect(composeEl()!.querySelector('.voice-start')).toBeNull()
    composeEl()!.querySelector<HTMLButtonElement>('.primary')!.click()
    expect(wrapper.emitted('save')).toBeUndefined()
    expect(postMessage).toHaveBeenCalledWith({ op: 'finish', id })
    speech('final', 'why please')
    await nextTick()
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['Explain why please'])
    expect(wrapper.emitted('save')).toHaveLength(1)
    expect(composeEl()!.querySelector('.live-ink, .waves')).toBeNull()
  })

  it('keeps the textarea and allows Ctrl+Enter while Stop awaits the final result', async () => {
    const postMessage = vi.fn()
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
    const wrapper = mountCompose({ inline: true })
    await vi.waitFor(() => expect(wrapper.find('.dictate').exists()).toBe(true))
    const input = wrapper.get('textarea')
    await input.trigger('keydown', { code: 'KeyV', ctrlKey: true, altKey: true })
    expect(input.attributes('placeholder')).toBe('Dictating…')
    const { id } = postMessage.mock.calls.find(([m]) => m.op === 'listen')![0]
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    expect(wrapper.emitted('save')).toBeUndefined()
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    expect(postMessage.mock.calls.filter(([m]) => m.op === 'finish')).toHaveLength(1)
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'New note' } }))
    await nextTick()
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['New note'])
    expect(wrapper.emitted('save')).toHaveLength(1)
    expect(document.activeElement).toBe(input.element)
  })

  it('discards only the recording and ignores a late final', async () => {
    const postMessage = vi.fn()
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
    const wrapper = mountCompose({ inline: true, modelValue: 'Original', images: ['shot.png'] })
    await vi.waitFor(() => expect(wrapper.find('.dictate').exists()).toBe(true))
    await wrapper.get('.dictate').trigger('click')
    const { id } = postMessage.mock.calls.find(([m]) => m.op === 'listen')![0]
    const speak = (type: string) => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text: 'words' } }))
    speak('partial')
    await nextTick()
    await wrapper.get('[title="Cancel dictation"]').trigger('click')
    await nextTick()
    expect(postMessage).toHaveBeenCalledWith({ op: 'cancel', id })
    speak('final')
    await nextTick()
    expect(wrapper.get('textarea').element.value).toBe('Original')
    expect(wrapper.find('.compose-thumb').exists()).toBe(true)
    expect(wrapper.emitted('cancel')).toBeUndefined()
    expect(wrapper.emitted('save')).toBeUndefined()
  })

  it('exposes dialog semantics and keeps keyboard focus in the composer', async () => {
    const wrapper = mountCompose({ modelValue: 'note' })
    await nextTick()

    const dialog = document.body.querySelector<HTMLElement>('.compose')
    const input = dialog?.querySelector<HTMLTextAreaElement>('.compose-input')
    const save = dialog?.querySelector<HTMLButtonElement>('.compose-btn.primary')
    expect(dialog?.getAttribute('role')).toBe('dialog')
    expect(dialog?.getAttribute('aria-label')).toBe('Add comment')
    expect(document.activeElement).toBe(input)

    save?.focus()
    save?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(input)
    wrapper.unmount()
  })

  it('emits save on Cmd+Enter and cancel on Escape', async () => {
    const wrapper = mountCompose({ anchor: { top: 10, left: 10 }, modelValue: 'note' })
    await nextTick()

    const input = document.body.querySelector('.compose-input') as HTMLTextAreaElement
    await input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
    expect(wrapper.emitted('save')).toBeTruthy()

    await input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(wrapper.emitted('cancel')).toBeTruthy()
    wrapper.unmount()
  })

  it('cancels on Escape from an action button', async () => {
    const wrapper = mountCompose({ modelValue: 'note' })
    await nextTick()
    const cancel = document.body.querySelector<HTMLButtonElement>('.compose-btn')
    cancel?.focus()
    cancel?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))

    expect(wrapper.emitted('cancel')).toHaveLength(1)
    wrapper.unmount()
  })

  // The popover focuses its textarea on open, so on a phone the keyboard comes
  // up right after it is placed. It has to move up out of the way: it is
  // position: fixed, so anything the keyboard covers is unreachable.
  it('re-clamps above the keyboard when the viewport shrinks after opening', async () => {
    const wrapper = mountCompose({ anchor: { top: 700, left: 20 }, modelValue: 'note' })
    await nextTick()
    expect(composeTop()).toBe(700)

    setViewportHeight(KEYBOARD_HEIGHT)
    await nextTick()
    expect(composeTop()).toBeLessThanOrEqual(KEYBOARD_HEIGHT - 8)

    // And drops back when the keyboard goes away.
    setViewportHeight(FULL_HEIGHT)
    await nextTick()
    expect(composeTop()).toBe(700)
    wrapper.unmount()
  })

  it('remeasures the rendered composer instead of relying on the fallback height', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300)
    const wrapper = mountCompose({ anchor: null, modelValue: 'note' })
    await wrapper.setProps({ anchor: { top: 700, left: 20 } })
    await nextTick()
    await new Promise<void>(resolve => setTimeout(resolve, 0))

    expect(composeTop()).toBe(FULL_HEIGHT - 300)
    wrapper.unmount()
  })

  it('leaves a popover that the keyboard does not reach where it is', async () => {
    const wrapper = mountCompose({ anchor: { top: 60, left: 20 }, modelValue: 'note' })
    await nextTick()

    setViewportHeight(KEYBOARD_HEIGHT)
    await nextTick()
    expect(composeTop()).toBe(60)
    wrapper.unmount()
  })

  it('does not render when anchor is null', async () => {
    const wrapper = mountCompose({ anchor: null, modelValue: '' })
    await nextTick()
    expect(document.body.querySelector('.compose')).toBeNull()
    wrapper.unmount()
  })
})

describe('CommentComposePopover workspace accent', () => {
  beforeEach(() => {
    setViewportHeight(FULL_HEIGHT)
    setActivePinia(createPinia())
  })

  // The accent lives on #ciao-app as an inherited custom property, so the body
  // teleport drops it and the composer's primary button comes back pink. The
  // workspace identity travels with the popover instead.
  it('carries the active workspace colour across the body teleport', async () => {
    const store = useProjectStore()
    store.workspaces = [workspace('personal', 'emerald'), workspace('work', 'amber')]
    store.activeWorkspace = 'personal'
    const wrapper = mountCompose({ modelValue: 'A comment' })
    await nextTick()

    expect(composeEl()!.getAttribute('data-workspace-color')).toBe('emerald')
    // Still the body-teleported box, not something that moved back into place.
    expect(composeEl()!.parentElement).toBe(document.body)
    wrapper.unmount()
  })

  it('follows a workspace switch without remounting', async () => {
    const store = useProjectStore()
    store.workspaces = [workspace('personal', 'emerald'), workspace('work', 'cyan')]
    store.activeWorkspace = 'personal'
    const wrapper = mountCompose({ modelValue: 'A comment' })
    await nextTick()
    expect(composeEl()!.getAttribute('data-workspace-color')).toBe('emerald')

    store.activeWorkspace = 'work'
    await nextTick()
    expect(composeEl()!.getAttribute('data-workspace-color')).toBe('cyan')

    // A colour change on the workspace record itself is the same case: the
    // preset can be edited in Settings while the popover is open.
    store.workspaces[1].color = 'violet'
    await nextTick()
    expect(composeEl()!.getAttribute('data-workspace-color')).toBe('violet')
    wrapper.unmount()
  })

  // Inside a modal dialog the Teleport is disabled and the popover stays in the
  // dialog's DOM, which does inherit from #ciao-app. Setting the attribute there
  // too keeps one code path and one look rather than two.
  it('keeps the workspace colour in inline (inside a dialog) mode', async () => {
    const store = useProjectStore()
    store.workspaces = [workspace('personal', 'amber')]
    const wrapper = mountCompose({ modelValue: 'A comment', inline: true })
    await nextTick()

    expect(composeEl()!.getAttribute('data-workspace-color')).toBe('amber')
    wrapper.unmount()
  })

  it('falls back to the default accent for a workspace with no preset', async () => {
    const store = useProjectStore()
    // No colour set at all, and then one that is not a known preset: neither
    // resolves to an accent, so both land on the documented default.
    store.workspaces = [workspace('personal')]
    const wrapper = mountCompose({ modelValue: 'A comment' })
    await nextTick()
    expect(composeEl()!.getAttribute('data-workspace-color')).toBe('amber')
    wrapper.unmount()

    store.workspaces = [workspace('personal', 'chartreuse')]
    const second = mountCompose({ modelValue: 'Another comment' })
    await nextTick()
    expect(composeEl()!.getAttribute('data-workspace-color')).toBe('amber')
    second.unmount()
  })
})
