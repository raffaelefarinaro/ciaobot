// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import FileViewerModal from '../FileViewerModal.vue'
import { pendingConfirm } from '../../lib/confirm'
import { useFileViewerStore } from '../../stores/fileViewer'
import { useProjectStore } from '../../stores/projects'

vi.mock('../FolderBrowser.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    __esModule: true,
    default: defineComponent({
      name: 'FolderBrowserStub',
      props: ['initialPath', 'chatId'],
      emits: ['navigate', 'open-file'],
      setup: () => () => h('div', { class: 'folder-browser-stub' }),
    }),
  }
})

let wrapper: ReturnType<typeof mount> | null = null

async function settle() {
  await nextTick()
  await nextTick()
  await new Promise<void>(resolve => setTimeout(resolve, 0))
}

function openViewer(options: { dirty?: boolean } = {}) {
  const store = useFileViewerStore()
  store.kind = 'text'
  store.path = 'notes/today.md'
  store.line = null
  store.content = 'Hello'
  store.loading = false
  store.error = ''
  store.chatId = 'chat-1'
  if (options.dirty) {
    store.editing = true
    store.editBuffer = 'Unsaved'
  }
  wrapper = mount(FileViewerModal, {
    attachTo: document.body,
  })
  store.isOpen = true
  store.loadToken++
  return store
}

function openFolderViewer(path = '/ws/exports') {
  const store = useFileViewerStore()
  store.setDockTarget('chat-1')
  store.kind = 'folder'
  store.path = path
  store.line = null
  store.content = ''
  store.loading = false
  store.error = ''
  store.chatId = 'chat-1'
  wrapper = mount(FileViewerModal, {
    attachTo: document.body,
  })
  store.isOpen = true
  store.loadToken++
  return store
}

async function openMoreMenu() {
  await wrapper!.get('button[aria-label="More file actions"]').trigger('keydown', { key: 'Enter' })
  await flushPromises()
}

function menuItems(): string[] {
  return Array.from(document.querySelectorAll('.fv-actions-menu button')).map(b => b.textContent?.trim() ?? '')
}

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  }))
}

describe('FileViewerModal', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    vi.stubGlobal('innerWidth', 600)
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(() => {
    pendingConfirm.value?.resolve(false)
    wrapper?.unmount()
    wrapper = null
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function imageDialog() {
    const chip = document.createElement('button')
    document.body.append(chip)
    function createMotion() {
      let finish!: () => void
      const finished = new Promise<void>(resolve => { finish = resolve })
      return {
        reverse: vi.fn(), playState: 'running', finished, cancel: finish,
        finish() {
          this.playState = 'finished'
          finish()
        },
      }
    }
    const motions: ReturnType<typeof createMotion>[] = []
    const animate = vi.fn(() => {
      const motion = createMotion()
      motions.push(motion)
      return motion
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this === chip ? new DOMRect(40, 400, 100, 40) : new DOMRect(0, 0, 500, 500)
    })
    const store = useFileViewerStore()
    store.setDockTarget('chat-1')
    store.openImageUrl('/api/images/a.png', 'a.png', 'chat-1', chip)
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate })
    onTestFinished(() => {
      chip.remove()
      if (original) Object.defineProperty(HTMLElement.prototype, 'animate', original)
      else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
    })
    wrapper = mount(FileViewerModal, { attachTo: document.body })
    return { chip, store, animate, motions }
  }

  it('returns to the chip on close and keeps the modal active until landing', async () => {
    const { store, animate, motions } = imageDialog()
    await settle()
    expect(animate).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ transform: 'translate(-160px, 170px) scale(0.2)' }),
    ]), expect.objectContaining({ duration: 310, direction: 'normal' }))
    motions.forEach(m => m.finish())
    await wrapper!.get('[aria-label="Close"]').trigger('click')
    expect(animate).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ duration: 310, direction: 'reverse' }))
    expect(store.isOpen).toBe(true)
    motions.forEach(m => m.finish())
    await flushPromises()
    expect(store.isOpen).toBe(false)
    expect(store.imageChip).toBeNull()
  })

  it('reverses an interrupted entrance without closing a replacement viewer', async () => {
    const { store, motions } = imageDialog()
    await settle()
    press(wrapper!.get('.fv-modal').element, 'Escape')
    await nextTick()
    expect(motions[0].reverse).toHaveBeenCalledOnce()
    store.openImageUrl('/api/images/b.png', 'b.png')
    await flushPromises()
    expect(store.isOpen).toBe(true)
    expect(wrapper!.get('.fv-img').attributes('src')).toBe('/api/images/b.png')
    expect(motions).toHaveLength(2)
  })

  it('closes immediately when the transcript has scrolled past the image chip', async () => {
    const { chip, store, animate, motions } = imageDialog()
    await settle()
    motions.forEach(m => m.finish())
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 500, 300)
    document.body.append(scroller)
    scroller.append(chip)
    onTestFinished(() => scroller.remove())
    await wrapper!.get('[aria-label="Close"]').trigger('click')
    expect(store.isOpen).toBe(false)
    expect(animate).toHaveBeenCalledTimes(2)
  })

  it('skips motion when reduced or when the chip disappears', async () => {
    let reduced = true
    vi.stubGlobal('matchMedia', () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} }))
    const { chip, store, animate } = imageDialog()
    await settle()
    chip.remove()
    reduced = false
    await wrapper!.get('[aria-label="Close"]').trigger('click')
    expect(store.isOpen).toBe(false)
    expect(animate).not.toHaveBeenCalled()
  })

  it('renders a labelled modal and focuses the viewer on open', async () => {
    openViewer()
    await settle()

    const dialog = wrapper!.get<HTMLElement>('.fv-modal')
    const title = wrapper!.get<HTMLElement>('.fv-title')
    const description = wrapper!.get<HTMLElement>('.fv-subtitle')

    expect(dialog.attributes('role')).toBe('dialog')
    expect(dialog.attributes('aria-modal')).toBe('true')
    expect(dialog.attributes('aria-labelledby')).toBe(title.attributes('id'))
    expect(dialog.attributes('aria-describedby')).toBe(description.attributes('id'))
    expect(title.text()).toBe('today.md')
    // The folder is shown; the full path is what a screen reader hears.
    expect(description.get('[aria-hidden="true"]').text()).toBe('notes')
    expect(description.get('.sr-only').text()).toBe('notes/today.md')
    expect(document.activeElement).toBe(dialog.element)
  })

it('opens a note at a named heading: scrolls to it once, marks it, and tints it briefly', async () => {
    vi.useFakeTimers()
    // Zero-delay timers and ticks only: the tint's own timer waits for the clock below.
    const flush = async () => { await nextTick(); await nextTick(); await vi.advanceTimersByTimeAsync(0); await nextTick() }
    const calls: ScrollToOptions[] = []
    const proto = Element.prototype as unknown as { scrollTo?: unknown }
    const original = proto.scrollTo
    proto.scrollTo = function scrollTo(options: ScrollToOptions) { calls.push(options) }
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: query.includes('reduce'), media: query })))
    try {
      const store = openViewer()
      store.path = 'Workspace/Care-Report.md'
      store.heading = 'hygiene'
      // The text arrives after the viewer has opened, as a fetch would.
      store.content = ''
      await flush()
      expect(calls).toEqual([])
      store.content = '# Care report\n\nHygiene ran.\n\n## What needs you\n\n1. Item\n\n## Hygiene\n\n- a finding\n'
      await flush()
      await flush()
      const target = () => wrapper!.findAll('.fv-md h2').find(h => h.text() === 'Hygiene')!
      expect(target().attributes('data-fv-target')).toBe('')
      expect(wrapper!.findAll('[data-fv-target]')).toHaveLength(1)
      expect(target().classes()).toContain('fv-heading-tint')
      // Reduced motion: the jump is instant.
      expect(calls).toHaveLength(1)
      expect(calls[0].behavior).toBe('auto')
      // The tint is brief; the mark stays.
      vi.advanceTimersByTime(1599)
      expect(target().classes()).toContain('fv-heading-tint')
      vi.advanceTimersByTime(1)
      expect(target().classes()).not.toContain('fv-heading-tint')
      expect(target().attributes('data-fv-target')).toBe('')
      // A later render of the same open keeps the mark and does not pull the reader back.
      store.content += '\n- another finding\n'
      await flush()
      expect(calls).toHaveLength(1)
      expect(target().attributes('data-fv-target')).toBe('')
    } finally {
      proto.scrollTo = original
      vi.useRealTimers()
    }
  })

  it('lands on the heading when the note body mounts after its text arrived', async () => {
    const calls: unknown[] = []
    const proto = Element.prototype as unknown as { scrollTo?: unknown }
    const original = proto.scrollTo
    proto.scrollTo = function scrollTo(options: unknown) { calls.push(options) }
    try {
      const store = openViewer()
      store.path = 'Workspace/Care-Report.md'
      store.heading = 'Hygiene'
      // The text lands while the viewer still shows its loading state.
      store.loading = true
      await settle()
      store.content = '# Care report\n\n## Hygiene\n\n- a finding\n'
      await settle()
      expect(calls).toEqual([])
      store.loading = false
      await settle()
      await settle()
      expect(calls).toHaveLength(1)
      expect(wrapper!.get('[data-fv-target]').text()).toBe('Hygiene')
    } finally {
      proto.scrollTo = original
    }
  })

  it('leaves a note at its top when the named heading is not there', async () => {
    const calls: unknown[] = []
    const proto = Element.prototype as unknown as { scrollTo?: unknown }
    const original = proto.scrollTo
    proto.scrollTo = function scrollTo(options: unknown) { calls.push(options) }
    try {
      const store = openViewer()
      store.path = 'Workspace/Care-Report.md'
      store.heading = 'Notes'
      store.content = '# Care report\n\n## Hygiene\n\n- a finding\n'
      await settle()
      await settle()
      expect(calls).toEqual([])
      expect(wrapper!.find('[data-fv-target]').exists()).toBe(false)
    } finally {
      proto.scrollTo = original
    }
  })

  it('marks HTML previews so mobile layout can remove the document inset', async () => {
    const store = openViewer()
    store.kind = 'html'
    store.path = 'Workspace/dashboard.html'
    await settle()

    expect(wrapper!.get('.fv-body').classes()).toContain('fv-body-html')
    expect(wrapper!.get('.fv-title').text()).toBe('dashboard.html')
  })

  it('names the dialog and frame from managed metadata and resets on workspace changes', async () => {
    const store = openViewer()
    store.kind = 'html'
    store.path = 'Artifacts/archived/orders-id/index.html'
    await settle()
    await import('../HtmlArtifactViewer.vue')
    await settle()
    expect(wrapper!.get('.fv-title').text()).toBe('Artifact')
    expect(wrapper!.find('.fv-subtitle').exists()).toBe(false)
    wrapper!.getComponent({ name: 'CreateArtifact' }).vm.$emit('artifact-title', 'Monthly orders')
    await nextTick()
    expect(wrapper!.get('.fv-title').text()).toBe('Monthly orders')
    expect(wrapper!.get('.fv-titles').html()).not.toContain('orders-id')
    expect(wrapper!.get('.hav-frame').attributes('title')).toBe('Artifact preview: Monthly orders')
    useProjectStore().activeWorkspace = 'another'
    await nextTick()
    expect(wrapper!.get('.fv-title').text()).toBe('Artifact')
  })

  it('gives an artifact selection the Markdown Comment button and type-to-comment', async () => {
    // The bridge used to draw its own orange pill inside the frame, and keys
    // typed into the frame never reached the page's type-to-comment listener.
    const store = openViewer()
    store.kind = 'html'
    store.path = 'Workspace/dashboard.html'
    store.htmlView = 'preview'
    await settle()
    const { default: HtmlArtifactViewer } = await import('../HtmlArtifactViewer.vue')
    for (let i = 0; i < 4; i++) await settle()
    const viewer = wrapper!.findComponent(HtmlArtifactViewer)
    expect(viewer.exists()).toBe(true)
    const frame = viewer.get('iframe').element
    const postMessage = vi.fn()
    Object.defineProperty(frame, 'contentWindow', { value: { postMessage }, configurable: true })
    frame.getBoundingClientRect = () => ({ top: 100, left: 50, bottom: 700, right: 650, width: 600, height: 600, x: 50, y: 100, toJSON: () => ({}) }) as DOMRect

    viewer.vm.$emit('selection', {
      selector: 'body > h2:nth-of-type(1)',
      quote: 'Revenue rose',
      startOffset: 0,
      endOffset: 12,
      elementTag: 'h2',
      rect: { top: 20, left: 30, bottom: 40, right: 120 },
    })
    await nextTick()
    const trigger = wrapper!.get('.fv-comment-trigger')
    expect(trigger.text()).toBe('Comment')

    viewer.vm.$emit('type-comment', { text: 'W' })
    await settle()

    expect(wrapper!.find('.fv-comment-trigger').exists()).toBe(false)
    const textarea = document.querySelector('.compose textarea') as HTMLTextAreaElement
    expect(textarea?.value).toBe('W')
    expect(postMessage).toHaveBeenCalledWith({ frame: 'ciao-artifact', type: 'ciao:clear-selection' }, '*')
    const pushes = postMessage.mock.calls.filter(c => c[0]?.type === 'ciao:apply-comments')
    expect(pushes[pushes.length - 1][0].comments).toEqual([
      expect.objectContaining({ selector: 'body > h2:nth-of-type(1)', quote: 'Revenue rose' }),
    ])
  })

  it('renders shared vault metadata and resolves related notes in the viewer', async () => {
    const store = openViewer()
    store.path = 'notes/lv-order-capture.md'
    store.markdownPaths = ['notes/lv-order-capture.md', 'notes/related-note.md']
    store.content = [
      '---',
      'type: project',
      'title: "LV order capture"',
      'description: "Read the order number."',
      'url: https://example.test/spec',
      'unsafe: javascript:alert(1)',
      'aliases:',
      '  - LV OCR',
      'related:',
      '  - "./related-note.md|Related note"',
      '---',
      '',
      '# LV order capture',
      '',
      'Body.',
    ].join('\n')
    await settle()

    const meta = wrapper!.get('.fv-meta')
    expect(meta.find('.fv-meta-name').exists()).toBe(false)
    expect(meta.get('.fv-meta-summary').text()).toBe('Read the order number.')
    expect(meta.text()).toContain('LV OCR')
    expect(meta.get('a[href="https://example.test/spec"]').text()).toBe('https://example.test/spec')
    expect(meta.text()).toContain('javascript:alert(1)')
    expect(meta.find('a[href^="javascript:"]').exists()).toBe(false)
    const related = meta.get('.fv-meta-link')
    expect(related.text()).toBe('Related note')
    expect(related.attributes('title')).toBe('notes/related-note.md')
  })

  it('pins from the viewer to the chat on screen and closes', async () => {
    const projects = useProjectStore()
    vi.spyOn(projects, 'pinFile').mockResolvedValue(true)
    const store = openViewer()
    store.setDockTarget('chat-1')
    await settle()
    const body = wrapper!.get('.fv-body').element
    Object.defineProperties(body, { scrollHeight: { value: 900 }, clientHeight: { value: 300 } })
    body.scrollTop = 300
    await wrapper!.get('button[aria-label="Pin to sidebar"]').trigger('click')
    await flushPromises()
    expect(projects.pinFile).toHaveBeenCalledWith('chat-1', 'notes/today.md')
    expect(store.dockPosition).toEqual({ path: 'notes/today.md', fraction: 0.5 })
    store.setDockTarget('chat-2')
    expect(store.dockPosition).toBeUndefined()
    expect(store.isOpen).toBe(false)
  })

  it('offers no pin where there is no split view', async () => {
    openViewer()
    await settle()
    expect(wrapper!.find('button[aria-label="Pin to sidebar"]').exists()).toBe(false)
  })

  it('offers a user-triggered native share of the opened text file', async () => {
    const share = vi.fn(async (_data: ShareData) => {})
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { share, canShare: () => true }))
    openViewer()
    await settle()
    await wrapper!.get('button[aria-label="More file actions"]').trigger('click')
    await settle()
    const item = Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent === 'Share file…')
    expect(item).toBeTruthy()
    item!.click()
    await flushPromises()
    expect(share).toHaveBeenCalledTimes(1)
    const file = share.mock.calls[0]![0].files![0]!
    expect(file.name).toBe('today.md')
    expect(await file.text()).toBe('Hello')
  })

  it('keeps Tab focus inside the viewer in both directions', async () => {
    openViewer()
    await settle()

    const buttons = wrapper!.findAll<HTMLButtonElement>('.fv-actions button:not([disabled])')
    const first = buttons[0].element
    const last = buttons.at(-1)!.element

    last.focus()
    press(last, 'Tab')
    expect(document.activeElement).toBe(first)
    first.focus()
    press(first, 'Tab', { shiftKey: true })
    expect(document.activeElement).toBe(last)
  })

  it('closes once on Escape and returns focus to the opener', async () => {
    const trigger = document.createElement('button')
    trigger.type = 'button'
    document.body.appendChild(trigger)
    trigger.focus()

    const store = openViewer()
    const close = vi.spyOn(store, 'close')
    await settle()
    press(wrapper!.get<HTMLElement>('.fv-modal').element, 'Escape')
    await flushPromises()
    await settle()

    expect(close).toHaveBeenCalledTimes(1)
    expect(store.isOpen).toBe(false)
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('closes a shared pin preview without removing the pin', async () => {
    const projects = useProjectStore()
    const unpin = vi.spyOn(projects, 'unpinFile').mockResolvedValue()
    const store = openViewer()
    store.sharedPinChatId = 'chat-1'
    await settle()

    await wrapper!.get('button[aria-label="Close"]').trigger('click')
    await flushPromises()

    expect(store.isOpen).toBe(false)
    expect(unpin).not.toHaveBeenCalled()
  })

  it('closes from an outside pointer and returns focus to the opener', async () => {
    const trigger = document.createElement('button')
    trigger.type = 'button'
    document.body.appendChild(trigger)
    trigger.focus()

    const store = openViewer()
    const close = vi.spyOn(store, 'close')
    await settle()
    wrapper!.get<HTMLElement>('.fv-backdrop').element.dispatchEvent(new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    }))
    await flushPromises()
    await settle()

    expect(close).toHaveBeenCalledTimes(1)
    expect(store.isOpen).toBe(false)
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('keeps a folder open for a press inside a VueFinder teleported menu, and still closes for an outside press', async () => {
    // VueFinder teleports its breadcrumb overflow and context menus to <body>; a press on them is not a dismissal.
    const themer = document.createElement('div')
    themer.className = 'vuefinder__themer'
    const menuItem = document.createElement('button')
    themer.appendChild(menuItem)
    document.body.appendChild(themer)

    const store = openFolderViewer()
    const dismiss = vi.spyOn(store, 'close')
    await settle()
    menuItem.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
    await flushPromises()
    await settle()
    expect(dismiss).not.toHaveBeenCalled()
    expect(store.isOpen).toBe(true)

    wrapper!.get<HTMLElement>('.fv-backdrop').element.dispatchEvent(new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    }))
    await flushPromises()
    await settle()
    expect(dismiss).toHaveBeenCalledTimes(1)
    themer.remove()
  })

  it('restores focus to the opener for each open while the modal stays mounted', async () => {
    const firstTrigger = document.createElement('button')
    const secondTrigger = document.createElement('button')
    document.body.append(firstTrigger, secondTrigger)
    firstTrigger.focus()

    const store = openViewer()
    await settle()
    press(wrapper!.get<HTMLElement>('.fv-modal').element, 'Escape')
    await flushPromises()
    await settle()
    expect(document.activeElement).toBe(firstTrigger)

    secondTrigger.focus()
    store.path = 'notes/second.md'
    store.isOpen = true
    store.loadToken++
    await settle()
    press(wrapper!.get<HTMLElement>('.fv-modal').element, 'Escape')
    await flushPromises()
    await settle()

    expect(document.activeElement).toBe(secondTrigger)
    firstTrigger.remove()
    secondTrigger.remove()
  })

  it('keeps the viewer open for a secondary or ctrl-click backdrop press', async () => {
    const store = openViewer()
    const close = vi.spyOn(store, 'close')
    await settle()
    const backdrop = wrapper!.get<HTMLElement>('.fv-backdrop').element

    backdrop.dispatchEvent(new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 2,
    }))
    backdrop.dispatchEvent(new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: true,
    }))
    await settle()

    expect(close).not.toHaveBeenCalled()
    expect(store.isOpen).toBe(true)
  })

  it('keeps a dirty viewer open when discard is declined', async () => {
    const confirmModule = await import('../../lib/confirm')
    const confirm = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    vi.spyOn(confirmModule, 'askConfirm').mockImplementation(confirm as never)

    const store = openViewer({ dirty: true })
    await settle()
    press(wrapper!.get<HTMLElement>('.fv-modal').element, 'Escape')
    await flushPromises()
    await settle()

    expect(confirm).toHaveBeenCalledWith(
      'You have unsaved file changes. Are you sure you want to close?',
      expect.objectContaining({ title: 'Discard unsaved changes?' }),
    )
    expect(store.isOpen).toBe(true)
    expect(wrapper!.find('.fv-modal').exists()).toBe(true)

    await wrapper!.get<HTMLButtonElement>('.fv-actions button[aria-label="Close"]').trigger('click')
    await flushPromises()
    await settle()
    expect(store.isOpen).toBe(false)
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it('opens a folder link inside a note through openLink', async () => {
    const store = openViewer()
    store.path = '/ws/notes/today.md'
    store.content = '[out](../exports/x)'
    await settle()
    const openLink = vi.spyOn(store, 'openLink').mockResolvedValue(true)
    await wrapper!.get<HTMLAnchorElement>('.fv-md a.file-link').trigger('click')
    expect(openLink).toHaveBeenCalledWith('/ws/exports/x', null, 'chat-1')
  })

  it.each([
    { selectionTop: 460, expectedTop: 600 },
    { selectionTop: 680, expectedTop: 12 },
  ])('docks Comment inside the reading pane for a touch selection at $selectionTop', async ({ selectionTop, expectedTop }) => {
    openViewer()
    await settle()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }))
    vi.stubGlobal('innerHeight', 760)
    // The modal starts below the status bar; the pane also excludes the header.
    const pane = new DOMRect(0, 104, 350, 656)
    vi.spyOn(wrapper!.get('.fv-modal').element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 52, 350, 708))
    for (const selector of ['.fv-main', '.fv-body']) {
      vi.spyOn(wrapper!.get(selector).element, 'getBoundingClientRect').mockReturnValue(pane)
    }
    const selection = window.getSelection()!
    selection.selectAllChildren(wrapper!.get('.fv-md p').element)
    Object.defineProperty(selection.getRangeAt(0), 'getClientRects', {
      value: () => [new DOMRect(16, selectionTop, 80, 20)],
    })
    document.dispatchEvent(new Event('selectionchange'))
    await nextTick()
    const trigger = wrapper!.get<HTMLElement>('.fv-main > .fv-comment-trigger').element
    expect(trigger.style.top).toBe(`${expectedTop}px`)
    expect(trigger.style.left).toBe('175px')
    selection.removeAllRanges()
  })

  it('keeps the nested comment composer focusable and Escape-local', async () => {
    const store = openViewer()
    store.content = 'Hello\n\n**Hello**'
    await settle()
    const text = wrapper!.get<HTMLElement>('.fv-md strong').element.firstChild
    const body = wrapper!.get<HTMLElement>('.fv-body').element
    const modal = wrapper!.get<HTMLElement>('.fv-modal').element
    const viewportRect = new DOMRect(0, 0, 800, 600)
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(viewportRect)
    vi.spyOn(modal, 'getBoundingClientRect').mockReturnValue(viewportRect)
    Object.defineProperty(body, 'clientWidth', { configurable: true, value: 800 })
    expect(text).toBeInstanceOf(Text)

    const range = document.createRange()
    range.setStart(text!, 0)
    range.setEnd(text!, 5)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const selectedRange = selection.getRangeAt(0)
    const rangeRect = new DOMRect(0, 1, 40, 16)
    Object.defineProperties(selectedRange, {
      getBoundingClientRect: { value: () => rangeRect },
      getClientRects: { value: () => [rangeRect] },
    })
    expect(selection.isCollapsed).toBe(false)
    document.dispatchEvent(new Event('selectionchange'))
    await nextTick()

    await wrapper!.get<HTMLButtonElement>('.fv-comment-trigger').trigger('click')
    await settle()

    const composer = document.body.querySelector<HTMLElement>('.compose')
    const input = document.body.querySelector<HTMLTextAreaElement>('.compose-input')
    expect(composer?.getAttribute('role')).toBe('dialog')
    expect(document.activeElement).toBe(input)
    expect(wrapper!.find('.fv-md strong .comment-highlight').exists()).toBe(true)

    press(input!, 'Escape')
    await settle()
    expect(document.body.querySelector('.compose')).toBeNull()
    expect(store.isOpen).toBe(true)
  })

  it('gives the internal read-comment popup a nested focus scope and local Escape', async () => {
    const projects = useProjectStore()
    projects.fileComments = {
      'notes/today.md': [{
        id: 'comment-1', path: 'notes/today.md', selection: 'Hello', comment: 'A note about this line', lineStart: 1, lineEnd: 1, createdAt: '2026-01-01T00:00:00Z',
      }],
    }
    const store = openViewer()
    await settle()
    const highlight = wrapper!.get<HTMLElement>('.comment-highlight')
    highlight.element.tabIndex = 0
    highlight.element.focus()
    highlight.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await settle()

    const popup = document.body.querySelector<HTMLElement>('.fv-comment-pop')
    expect(popup).not.toBeNull()
    expect(popup?.getAttribute('role')).toBe('dialog')
    expect(popup?.getAttribute('aria-label')).toBe('Comment')
    expect(document.activeElement).toBe(popup?.querySelector('button'))

    popup!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await settle()
    expect(document.body.querySelector('.fv-comment-pop')).toBeNull()
    expect(store.isOpen).toBe(true)
    expect(document.activeElement).toBe(highlight.element)
  })

  it('clamps the read popup inside the viewer pane near the mobile bottom edge', async () => {
    const projects = useProjectStore()
    projects.fileComments = {
      'notes/today.md': [{
        id: 'comment-2', path: 'notes/today.md', selection: 'Hello', comment: 'Keep me visible', lineStart: 1, lineEnd: 1, createdAt: '2026-01-01T00:00:00Z',
      }],
    }
    openViewer()
    await settle()
    const main = wrapper!.get<HTMLElement>('.fv-main')
    Object.defineProperty(main.element, 'clientHeight', { configurable: true, value: 200 })
    vi.spyOn(main.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 200))
    const highlight = wrapper!.get<HTMLElement>('.comment-highlight')
    vi.spyOn(highlight.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 180, 80, 16))
    highlight.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await settle()

    const popup = document.body.querySelector<HTMLElement>('.fv-comment-pop')
    expect(popup).not.toBeNull()
    // 180 + 6 + the 96px fallback is below the 200px pane; the popup is
    // pulled up to its bottom edge instead of becoming unreachable.
    expect(parseFloat(popup!.style.top)).toBe(104)
  })

  it('focuses the textarea when edit mode opens', async () => {
    const store = openViewer()
    await settle()
    store.startEditing()
    store.editBuffer = 'Changed'
    await settle()

    expect(document.activeElement).toBe(wrapper!.get<HTMLTextAreaElement>('.fv-edit-textarea').element)
  })

  it('removes its dismissal listeners on unmount', async () => {
    const store = openViewer()
    const close = vi.spyOn(store, 'close')
    await settle()
    wrapper?.unmount()
    wrapper = null

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    await flushPromises()

    expect(close).not.toHaveBeenCalled()
  })

  it('renders the folder browser for a folder and hides file-only actions', async () => {
    openFolderViewer()
    await settle()
    await flushPromises()

    const stub = wrapper!.findComponent({ name: 'FolderBrowserStub' })
    expect(stub.exists()).toBe(true)
    expect(stub.props('initialPath')).toBe('/ws/exports')
    expect(wrapper!.get('.fv-title').text()).toBe('exports')
    expect(wrapper!.get('.fv-body').classes()).toContain('fv-body-folder')
    expect(wrapper!.get('.fv-body').classes()).not.toContain('fv-body-csv')
    const labels = wrapper!.findAll('.fv-header button').map(b => b.attributes('aria-label') || b.text())
    expect(labels).not.toContain('Discuss')
    expect(labels).not.toContain('Pin to sidebar')
  })

  it('offers Pin to sidebar for a file on the same chat (control for the folder case)', async () => {
    useFileViewerStore().setDockTarget('chat-1')
    openViewer()
    await settle()
    const labels = wrapper!.findAll('.fv-header button').map(b => b.attributes('aria-label') || b.text())
    expect(labels).toContain('Pin to sidebar')
  })

  it('a folder with a file-like name is still a folder', async () => {
    openFolderViewer('/ws/data.csv')
    await settle()
    await flushPromises()
    expect(wrapper!.get('.fv-body').classes()).not.toContain('fv-body-csv')
    expect(wrapper!.findComponent({ name: 'FolderBrowserStub' }).exists()).toBe(true)

    wrapper!.unmount()
    openFolderViewer('/ws/notes.md')
    await settle()
    await flushPromises()
    await openMoreMenu()
    expect(menuItems()).not.toContain('Open in memory map')
  })

  it('opens a file picked in the folder browser', async () => {
    const store = openFolderViewer()
    await settle()
    await flushPromises()
    const openFromFolder = vi.spyOn(store, 'openFromFolder').mockResolvedValue(true)
    wrapper!.findComponent({ name: 'FolderBrowserStub' }).vm.$emit('open-file', '/ws/exports/a.md')
    expect(openFromFolder).toHaveBeenCalledWith('/ws/exports/a.md', 'chat-1')
  })

  it.each(['trip.html', 'Artifacts/active/trip/index.html'])('defers %s refresh until review ends', async path => {
    const projects = useProjectStore()
    projects.activeChatId = 'chat-1'
    projects.chats = [{ chat_id: 'chat-1', local: true } as typeof projects.chats[number]]
    const store = openViewer()
    store.path = path
    store.kind = 'html'
    projects.streaming['chat-1'] = true
    await vi.waitFor(() => expect(wrapper!.find('.hav-frame').exists()).toBe(true))
    const frame = wrapper!.get('.hav-frame').element as HTMLIFrameElement
    const token = store.loadToken
    window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, origin: 'null',
      data: { type: 'ciao:send', message: 'Find hotels' } }))
    await nextTick()
    await wrapper!.get('.hav-request textarea').setValue('Edited')
    projects.streaming['chat-1'] = false
    await settle()
    expect(store.loadToken).toBe(token)
    expect((wrapper!.get('.hav-request textarea').element as HTMLTextAreaElement).value).toBe('Edited')
    await wrapper!.get('.hav-request .btn-small').trigger('click')
    await settle()
    expect(store.loadToken).toBe(token + 1)
  })

  it('a stream ending does not reload a folder as a file', async () => {
    const store = openFolderViewer()
    await settle()
    const open = vi.spyOn(store, 'open')
    const projects = useProjectStore()
    projects.streaming['chat-1'] = true
    await settle()
    projects.streaming['chat-1'] = false
    await settle()
    expect(open).not.toHaveBeenCalled()
    expect(store.kind).toBe('folder')
  })

  it('Show in folder opens the file\'s folder', async () => {
    const store = openViewer()
    store.path = '/ws/notes/today.md'
    const openFolder = vi.spyOn(store, 'openFolder').mockResolvedValue(true)
    await settle()
    await openMoreMenu()
    const item = Array.from(document.querySelectorAll<HTMLElement>('.fv-actions-menu button'))
      .find(b => b.textContent?.trim() === 'Show in folder')!
    item.click()
    await flushPromises()
    expect(openFolder).toHaveBeenCalledWith('/ws/notes', 'chat-1')
  })

  it('a bare relative name offers no Show in folder', async () => {
    const store = openViewer()
    store.path = 'today.md'
    await settle()
    await openMoreMenu()
    expect(menuItems()).not.toContain('Show in folder')
  })

  it('a folder menu has Copy path and Open in default app but no Show in folder, Download or Share', async () => {
    openFolderViewer()
    await settle()
    await openMoreMenu()
    const items = menuItems()
    expect(items).toContain('Copy path')
    expect(items).not.toContain('Show in folder')
    expect(items).not.toContain('Download')
    expect(items).not.toContain('Share file…')
  })

  it('a folder with no path has no Copy path', async () => {
    openFolderViewer('')
    await settle()
    await openMoreMenu()
    expect(menuItems()).not.toContain('Copy path')
  })

  it('offers the original document when its preview is unavailable', async () => {
    const store = openViewer()
    store.path = '/ws/exports/Project brief.docx'
    store.downloadPath = store.path
    store.error = 'Unsupported file type.'
    await settle()
    const link = wrapper!.get<HTMLAnchorElement>('.fv-error a[download]')
    expect(link.text()).toBe('Download original')
    expect(link.attributes('href')).toBe('/api/workspace-binary?path=%2Fws%2Fexports%2FProject%20brief.docx&download=1')
  })

  it('keeps two text actions visible and puts the file utilities in one menu', async () => {
    openViewer()
    await settle()

    const header = document.querySelector<HTMLElement>('.fv-header')!
    const labels = Array.from(header.querySelectorAll('button')).map(b => b.getAttribute('aria-label') || b.textContent?.trim())
    expect(labels).toContain('Discuss')
    expect(labels).toContain('More file actions')
    // The utilities are no longer a row of header icons.
    expect(header.querySelector('[aria-label="Download"]')).toBeNull()
    expect(header.querySelector('[aria-label="Copy path"]')).toBeNull()
  })

  it('renders the comment compose popover in place when asked to', async () => {
    const { default: CommentComposePopover } = await import('../CommentComposePopover.vue')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const inline = mount(CommentComposePopover, {
      attachTo: host,
      props: { anchor: { top: 10, left: 10 } as never, modelValue: 'note', inline: true },
    })
    await settle()
    // Rendered in place, not teleported to <body>: reka disables pointer
    // events outside a modal dialog and closes it on an outside click, so a
    // teleported popover inside the file viewer could not be used.
    expect(host.querySelector('.compose')).not.toBeNull()
    inline.unmount()
    host.remove()
  })

  it('keeps the file viewer comment popovers inside the dialog', async () => {
    openViewer()
    await settle()
    const popovers = wrapper!.findAllComponents({ name: 'CommentComposePopover' })
    expect(popovers.length).toBeGreaterThan(0)
    for (const popover of popovers) expect(popover.props('inline')).toBe(true)
  })

  it('offers Continue this chat for an archived transcript', async () => {
    const projects = useProjectStore()
    const continueArchived = vi.spyOn(projects, 'continueArchivedChat').mockResolvedValue(undefined as never)
    const store = openViewer()
    store.path = 'memory-vault/Logs/Chats/chat-old/claude/x.md'
    await settle()
    const button = wrapper!.find('.fv-continue-btn')
    expect(button.exists()).toBe(true)
    await button.trigger('click')
    await settle()
    expect(continueArchived).toHaveBeenCalledWith('chat-old')
    expect(store.isOpen).toBe(false)
  })

  it('shows why an image failed to load', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    const store = openViewer()
    await store.openImage('/ws/pic.png')
    await settle()
    await wrapper!.get('img.fv-img').trigger('error')
    await settle()
    expect(wrapper!.get('.fv-error').text()).toBe('File not found.')
    expect(wrapper!.find('img.fv-img').exists()).toBe(false)
  })

  it('clears a previous image error when the same image is reopened', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    const store = openViewer()
    await store.openImage('/ws/pic.png')
    await settle()
    await wrapper!.get('img.fv-img').trigger('error')
    await settle()
    expect(wrapper!.get('.fv-error').text()).toBe('File not found.')

    // Reopen the same path without a close: close() clears the path, which the
    // imageSrc watcher already reacts to, so only this path exposes a stale error.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bytes', { status: 200 })))
    await store.openImage('/ws/pic.png')
    await settle()
    expect(wrapper!.find('.fv-error').exists()).toBe(false)
    expect(wrapper!.find('img.fv-img').exists()).toBe(true)
  })
})
