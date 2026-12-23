// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { useArtifactSelection } from '../../composables/useArtifactSelection'
import HtmlArtifactViewer from '../HtmlArtifactViewer.vue'

function mountViewer(props: Partial<InstanceType<typeof HtmlArtifactViewer>['$props']> = {}) {
  return mount(HtmlArtifactViewer, {
    props: {
      filePath: 'Workspace/dashboard.html',
      reloadToken: 42,
      view: 'preview',
      source: '<h1>hi</h1>',
      ...props,
    },
  })
}

describe('HtmlArtifactViewer', () => {
  it('moves the same draft anchor with the frame highlight even when it scrolls offscreen', () => {
    const container = document.createElement('div')
    Object.defineProperty(container, 'clientWidth', { value: 800 })
    const draftAnchor = ref({ top: 200, left: 80 })
    const original = draftAnchor.value
    const draftHighlight = ref({ id: '__draft__', selector: 'p', quote: 'hello', draft: true })
    const wrapper = mountViewer()
    try {
      const frame = wrapper.get('iframe').element as HTMLIFrameElement
      const source = { postMessage: vi.fn() } as unknown as Window
      Object.defineProperty(frame, 'contentWindow', { value: source, configurable: true })
      frame.getBoundingClientRect = () => new DOMRect(40, 80, 600, 400)
      const selection = useArtifactSelection({
        frameEl: () => frame, containerEl: ref(container), draftAnchor, draftHighlight,
      })
      const send = (bottom: number) => window.dispatchEvent(new MessageEvent('message', {
        source,
        data: {
          frame: 'ciao-artifact', type: 'ciao:artifact-comment', action: 'draft-moved',
          rect: { top: bottom - 20, bottom, left: 10, right: 70 },
        },
      }))
      send(NaN)
      send(-120)
      const events = wrapper.emitted<[DOMRect]>('draft-moved')!
      expect(events).toHaveLength(1)
      selection.onDraftMoved(events[0][0])
      expect(draftAnchor.value).toBe(original)
      expect(original).toEqual({ top: -38, left: 116 })
      expect(selection.trigger.value).toBeNull()
    } finally {
      wrapper.unmount()
    }
  })

  it('discards stale size checks and downloads the exact resolved file outside the sandbox', async () => {
    const oversized = () => new Response(null, { status: 413, headers: {
      'X-Ciao-File-Size': '12582912',
      'X-Ciao-Display-Path': encodeURIComponent('/vault/first & last.html'),
    } })
    let resolveOld!: (response: Response) => void
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(new Promise<Response>(resolve => { resolveOld = resolve }))
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(oversized())
    const wrapper = mountViewer()
    try {
      expect(fetch.mock.calls[0][1]?.method).toBe('HEAD')
      await wrapper.setProps({ filePath: 'new.html' })
      resolveOld(oversized())
      await flushPromises()
      expect(wrapper.find('iframe').exists()).toBe(true)
      await wrapper.setProps({ reloadToken: 43 })
      await flushPromises()
      expect(wrapper.find('iframe').exists()).toBe(false)
      expect(wrapper.get('a[download]').attributes('href')).toBe('/api/workspace-binary?path=%2Fvault%2Ffirst%20%26%20last.html&download=1')
      await wrapper.setProps({ view: 'code' })
      expect(wrapper.find('a[download]').exists()).toBe(false)
    } finally {
      wrapper.unmount()
      fetch.mockRestore()
    }
  })

  it('renders the artifact in a frame by default', () => {
    const frame = mountViewer().get('iframe')
    expect(frame.attributes('title')).toBe('Artifact preview: dashboard.html')
    expect(frame.attributes('src')).toBe(
      '/api/workspace-html?path=Workspace%2Fdashboard.html&t=42',
    )
  })

  it('sandboxes the frame without same-origin access', () => {
    // The one attribute that must never appear: with allow-same-origin the
    // artifact's script would run with the user's session and full access to
    // the embedding app. Keep this assertion even if the list grows.
    const sandbox = mountViewer().get('iframe').attributes('sandbox')
    expect(sandbox).toBe('allow-scripts')
    expect(sandbox).not.toContain('allow-same-origin')
  })

  it('unmounts the frame in Code view so artifact script stops running', () => {
    const wrapper = mountViewer({ view: 'code' })
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(wrapper.get('.hav-code').text()).toContain('<h1>hi</h1>')
  })

  it('emits the requested view when a tab is clicked', async () => {
    const wrapper = mountViewer()
    expect(wrapper.get('[aria-pressed="true"]').text()).toBe('Preview')
    await wrapper.findAll('.hav-tab')[1].trigger('click')
    expect(wrapper.emitted('update:view')).toEqual([['code']])
    await wrapper.setProps({ view: 'code' })
    expect(wrapper.get('[aria-pressed="true"]').text()).toBe('Code')
    expect(wrapper.find('iframe').exists()).toBe(false)
  })

  it('shows source lines under the toggle until code arrives', async () => {
    const wrapper = mountViewer({ view: 'code', sourceLoading: true })
    expect(wrapper.get('[role=status]').attributes('aria-label')).toBe('Loading source')
    expect(wrapper.findAll('.hav-code .sk-line')).toHaveLength(8)
    await wrapper.setProps({ sourceLoading: false })
    expect(wrapper.find('[role=status]').exists()).toBe(false)
    expect(wrapper.get('.hav-code').text()).toContain('<h1>hi</h1>')
  })

  it('shows a source error without hiding the toggle', () => {
    const wrapper = mountViewer({ view: 'code', source: '', sourceError: 'Source is too large to show (>2 MB).' })
    expect(wrapper.get('.hav-note-error').text()).toContain('too large')
    expect(wrapper.findAll('.hav-tab')).toHaveLength(2)
  })

  it('emits compose-comment for a bridge compose message from the frame', async () => {
    const wrapper = mountViewer()
    const frame = wrapper.get('iframe')
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame.element, 'contentWindow', { value: fakeWindow, configurable: true })
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWindow as unknown as MessageEventSource,
      data: {
        frame: 'ciao-artifact',
        type: 'ciao:artifact-comment',
        action: 'compose',
        selector: 'div:nth-of-type(1) > p:nth-of-type(1)',
        quote: 'Revenue rose',
        startOffset: 3,
        endOffset: 15,
        elementTag: 'p',
        x: 12,
        y: 34,
      },
    }))
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('compose-comment')).toEqual([[
      {
        selector: 'div:nth-of-type(1) > p:nth-of-type(1)',
        quote: 'Revenue rose',
        startOffset: 3,
        endOffset: 15,
        elementTag: 'p',
        wholeElement: undefined,
        frameX: 12,
        frameY: 34,
      },
    ]])
  })

  it('ignores bridge messages from other windows or with wrong markers', async () => {
    const wrapper = mountViewer()
    const frame = wrapper.get('iframe')
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame.element, 'contentWindow', { value: fakeWindow, configurable: true })
    window.dispatchEvent(new MessageEvent('message', {
      source: null,
      data: { frame: 'ciao-artifact', type: 'ciao:artifact-comment', action: 'compose', selector: 'p', quote: 'x', startOffset: 0, endOffset: 1, x: 0, y: 0 },
    }))
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWindow as unknown as MessageEventSource,
      data: { frame: 'ciao-artifact', type: 'other', action: 'compose' },
    }))
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('compose-comment')).toBeUndefined()
  })

  it('emits bridge-ready so the parent can push highlights after a frame load', async () => {
    // The load-time handshake. Without it the parent's only push came from a
    // watcher that fires before the new document exists, so a reopened
    // artifact showed none of its stored marks.
    const wrapper = mountViewer()
    const frame = wrapper.get('iframe')
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame.element, 'contentWindow', { value: fakeWindow, configurable: true })
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWindow as unknown as MessageEventSource,
      data: { frame: 'ciao-artifact', type: 'ciao:artifact-comment', action: 'ready' },
    }))
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('bridge-ready')).toHaveLength(1)
    expect(wrapper.emitted('compose-comment')).toBeUndefined()
  })

  it('unlocks the in-frame compose half on ready', async () => {
    // The bridge keeps its compose half inert until a parent speaks. Relying on the
    // highlight push to double as that signal would leave compose dead
    // wherever the parent skips the push (outside Preview, non-artifact
    // files), so the viewer says it explicitly.
    const wrapper = mountViewer()
    const frame = wrapper.get('iframe')
    const postMessage = vi.fn()
    const fakeWindow = { postMessage } as unknown as Window
    Object.defineProperty(frame.element, 'contentWindow', { value: fakeWindow, configurable: true })
    window.dispatchEvent(new MessageEvent('message', {
      source: fakeWindow as unknown as MessageEventSource,
      data: { frame: 'ciao-artifact', type: 'ciao:artifact-comment', action: 'ready' },
    }))
    await wrapper.vm.$nextTick()

    expect(postMessage).toHaveBeenCalledWith(
      { frame: 'ciao-artifact', type: 'ciao:comments-enable' },
      '*',
    )
  })

  it('rejects frame messages while no frame is mounted', async () => {
    // The guard used to read `frameEl.value !== null`, which is always true
    // for an unmounted template ref (`undefined`), leaving only
    // `e.source === undefined` behind it.
    const wrapper = mountViewer({ view: 'code' })
    window.dispatchEvent(new MessageEvent('message', {
      source: undefined,
      data: { frame: 'ciao-artifact', type: 'ciao:artifact-comment', action: 'ready' },
    }))
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('bridge-ready')).toBeUndefined()
  })

  it('sendHighlights posts the comment list into the frame', () => {
    const wrapper = mountViewer()
    const postMessage = vi.fn()
    const frame = wrapper.get('iframe')
    Object.defineProperty(frame.element, 'contentWindow', {
      value: { postMessage } as unknown as Window,
      configurable: true,
    })
    wrapper.vm.sendHighlights([{ id: 'c1', selector: 'h1', quote: 'hi' }])
    expect(postMessage).toHaveBeenCalledWith(
      {
        frame: 'ciao-artifact',
        type: 'ciao:apply-comments',
        comments: [{ id: 'c1', selector: 'h1', quote: 'hi' }],
      },
      '*',
    )
  })

  // The frame reports selections and keystrokes; the page owns the button and
  // the composer, so the viewer's job is to validate and relay them.
  function withFrame(wrapper: ReturnType<typeof mountViewer>) {
    const postMessage = vi.fn()
    const fakeWindow = { postMessage } as unknown as Window
    Object.defineProperty(wrapper.get('iframe').element, 'contentWindow', { value: fakeWindow, configurable: true })
    const send = (data: Record<string, unknown>) => window.dispatchEvent(new MessageEvent('message', {
      source: fakeWindow as unknown as MessageEventSource,
      data: { frame: 'ciao-artifact', type: 'ciao:artifact-comment', ...data },
    }))
    return { postMessage, send }
  }

  it('relays a reported selection with its end box', async () => {
    const wrapper = mountViewer()
    const { send } = withFrame(wrapper)
    send({
      action: 'selection',
      selector: 'body > table:nth-of-type(1)',
      quote: 'Name Owner',
      startOffset: 0,
      endOffset: 20,
      elementTag: 'tr',
      rect: { top: 5, left: 6, bottom: 25, right: 80 },
    })
    // Malformed boxes are dropped: frame messages are untrusted.
    send({ action: 'selection', selector: 'p', quote: 'x', startOffset: 0, endOffset: 1, rect: { top: 'a' } })
    send({ action: 'selection-cleared' })
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('selection')).toEqual([[{
      selector: 'body > table:nth-of-type(1)',
      quote: 'Name Owner',
      startOffset: 0,
      endOffset: 20,
      elementTag: 'tr',
      rect: { top: 5, left: 6, bottom: 25, right: 80 },
    }]])
    expect(wrapper.emitted('selection-cleared')).toHaveLength(1)
  })

  it('relays type-to-comment text only, capped, never files', async () => {
    // Frame messages can be forged, and forwarded files would be uploaded as
    // comment images with no user action.
    const wrapper = mountViewer()
    const { send } = withFrame(wrapper)
    const image = new File(['x'], 'shot.png', { type: 'image/png' })
    send({ action: 'type', text: 'R', files: [image] })
    send({ action: 'type', text: '', files: [image] })
    send({ action: 'type', text: 'z'.repeat(20_000) })
    await wrapper.vm.$nextTick()

    const emitted = wrapper.emitted('type-comment') as [{ text: string }][]
    expect(emitted).toHaveLength(2)
    expect(emitted[0]).toEqual([{ text: 'R' }])
    expect(emitted[1][0].text).toHaveLength(10_000)
  })

  it('tells the frame when a composer is open, again after a reload', async () => {
    const wrapper = mountViewer()
    const { postMessage, send } = withFrame(wrapper)
    wrapper.vm.setBusy(true)
    expect(postMessage).toHaveBeenLastCalledWith({ frame: 'ciao-artifact', type: 'ciao:comments-busy', busy: true }, '*')

    postMessage.mockClear()
    send({ action: 'ready' })
    await wrapper.vm.$nextTick()
    expect(postMessage).toHaveBeenCalledWith({ frame: 'ciao-artifact', type: 'ciao:comments-busy', busy: true }, '*')
  })

  it('clears the reported selection when the document goes away', async () => {
    // Code view unmounts the frame and a reload swaps the document; neither
    // sends selection-cleared, so the page's button would linger.
    const wrapper = mountViewer()
    await wrapper.setProps({ view: 'code' })
    expect(wrapper.emitted('selection-cleared')).toHaveLength(1)
    await wrapper.setProps({ view: 'preview', reloadToken: 43 })
    expect(wrapper.emitted('selection-cleared')).toHaveLength(2)
  })

  it('clearSelection asks the frame to drop its native selection', () => {
    const wrapper = mountViewer()
    const { postMessage } = withFrame(wrapper)
    wrapper.vm.clearSelection()
    expect(postMessage).toHaveBeenCalledWith({ frame: 'ciao-artifact', type: 'ciao:clear-selection' }, '*')
  })
})
