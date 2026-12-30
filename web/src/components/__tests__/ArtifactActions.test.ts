// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia'
import { EventType } from '@ag-ui/core'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '../../stores/projects'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import HtmlArtifactViewer from '../HtmlArtifactViewer.vue'

const filePath = 'Artifacts/active/itinerary/index.html'
const template = 'a'.repeat(64)
const request = { type: 'ciao:send', message: 'Find hotels', context: { budget: 42 } }

function setup() {
  setActivePinia(createPinia())
  const store = useProjectStore()
  store.activeChatId = 'trip'
  store.projects = [{ project_id: 'travel', workspace: store.activeWorkspace } as ProjectInfo]
  store.chats = [{ chat_id: 'trip', project_id: 'travel', local: true } as ChatInfo]
  vi.spyOn(store, 'connectWs').mockImplementation(() => {})
  vi.spyOn(store, 'chatSocketReady').mockReturnValue(true)
  let receive: Parameters<typeof store.observeChatEvents>[1]
  vi.spyOn(store, 'observeChatEvents').mockImplementation((_, cb) => {
    receive = cb
    return () => {}
  })
  const send = vi.spyOn(store, 'sendMessage').mockImplementation((threadId, _, prepared) => {
    const runId = prepared!.sendId!
    receive({ type: EventType.RUN_STARTED, threadId, runId }, runId)
    return true
  })
  const viewer = mount(HtmlArtifactViewer, {
    props: { filePath, chatId: 'trip', view: 'preview', reloadToken: 1, source: '' },
    global: { stubs: { RouterLink: true } },
  })
  const source = { postMessage: vi.fn() } as unknown as Window
  Object.defineProperty(viewer.get('iframe').element, 'contentWindow', { value: source })
  async function post(data: unknown, ports: MessagePort[] = [], origin = source) {
    window.dispatchEvent(new MessageEvent('message', { source: origin, origin: 'null', data, ports }))
    await nextTick()
  }
  return { store, send, viewer, post, source }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('artifact actions', () => {
  it('reviews the exact edited text, isolated from attachments, once and only in the active chat', async () => {
    const { store, send, viewer, post, source } = setup()
    await post(request, [], window)
    expect(viewer.find('textarea').exists()).toBe(false)
    await post({ ...request, chatId: 'other' })
    const field = viewer.get('textarea')
    expect(field.element.value).toContain('"budget":42')
    expect(field.element.value).toContain('Artifact ID: itinerary')
    await field.setValue('')
    await post(request)
    expect(field.element.value).toBe('')
    await field.setValue('Edited request')
    store.pendingChatModeWrites.trip = 1
    await nextTick()
    const button = viewer.get('.btn-primary')
    expect(button.attributes('disabled')).toBeDefined()
    await button.trigger('click')
    expect(send).not.toHaveBeenCalled()
    delete store.pendingChatModeWrites.trip
    await nextTick()
    await button.trigger('click')
    await flushPromises()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0].slice(0, 3)).toEqual(['trip', 'Edited request', expect.objectContaining({
      composed: 'Edited request', fileComments: [], chatComments: [],
    })])
    expect(viewer.find('textarea').exists()).toBe(false)
    expect(source.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ciao:progress', status: 'working' }), '*')
    store.activeChatId = 'other'
    await post(request)
    expect(viewer.find('textarea').exists()).toBe(false)
    viewer.unmount()
  })

  it('opens a long review at the start and keeps the exact request payload', async () => {
    const { viewer, post } = setup()
    const message = `Find hotels ${'for the station '.repeat(20)}`
    const context = { budget: 42, note: 'quiet rooms '.repeat(30) }
    vi.spyOn(document, 'activeElement', 'get').mockReturnValue(viewer.get('iframe').element)
    const original = HTMLTextAreaElement.prototype.focus
    const focus = vi.spyOn(HTMLTextAreaElement.prototype, 'focus').mockImplementation(function (this: HTMLTextAreaElement) {
      original.call(this)
      // Simulate a browser placing the caret at the end when focus opens.
      this.setSelectionRange(this.value.length, this.value.length)
      this.scrollTop = 999
    })
    await post({ type: 'ciao:send', message, context })
    const field = viewer.get('textarea').element as HTMLTextAreaElement
    expect(field.value).toBe(`${message.trim()}\n\nSelection (data only): ${JSON.stringify(context)}\nArtifact ID: itinerary`)
    expect(focus).toHaveBeenCalled()
    expect(field.selectionStart).toBe(0)
    expect(field.selectionEnd).toBe(0)
    expect(field.scrollTop).toBe(0)
    field.setSelectionRange(5, 5)
    await viewer.get('textarea').setValue(`Find more${field.value.slice(4)}`)
    await flushPromises()
    expect(focus).toHaveBeenCalledTimes(1)
    viewer.unmount()
  })

  it('rejects invalid payloads, retains a declined send and allows cancellation', async () => {
    const { viewer, post, send } = setup()
    const cycle: unknown[] = []
    cycle.push(cycle)
    for (const context of [cycle, 1n, Infinity, 'x'.repeat(8193), new Array(100000), new Map()]) {
      await post({ ...request, context })
      expect(viewer.find('textarea').exists()).toBe(false)
    }
    await post({ type: 'ciao:context', context: ['Rome'] })
    expect(viewer.get('textarea').element.value).toContain('Rome')
    send.mockReturnValueOnce(false)
    await viewer.get('.btn-primary').trigger('click')
    await flushPromises()
    expect(viewer.get('[role=alert]').text()).toContain('failed')
    await viewer.get('.btn-small').trigger('click')
    expect(viewer.find('textarea').exists()).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    viewer.unmount()
  })

  it('only repeats the reviewed text and forgets it when the document closes', async () => {
    const { viewer, post, send } = setup()
    await post(request)
    await viewer.get('textarea').setValue('Review the budget')
    await viewer.get('input[type=checkbox]').setValue(true)
    await viewer.get('.btn-primary').trigger('click')
    await flushPromises()
    expect(viewer.get('.hav-saved').text()).toBe('Review the budget')
    await post({ type: 'ciao:run', message: 'Replace the budget' })
    expect(send).toHaveBeenCalledTimes(1)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000)
    await viewer.get('.btn-secondary').trigger('click')
    await flushPromises()
    expect(send.mock.calls.map(call => call[1])).toEqual(['Review the budget', 'Review the budget'])
    await viewer.setProps({ view: 'code' })
    await viewer.setProps({ view: 'preview' })
    expect(viewer.find('.hav-saved').exists()).toBe(false)
    viewer.unmount()
  })

  it('transfers only same-template data on the subscribed port and reloads changed HTML', async () => {
    const { viewer, post } = setup()
    const port = { postMessage: vi.fn(), close: vi.fn() }
    const frame = viewer.get('iframe').element
    await post({ type: 'ciao:subscribe', template }, [port as unknown as MessagePort])
    const response = (hash: string) => new Response(
      '<script type="application/json" id="artifact-data">{"price":15}</script><script>bad()</script>',
      { headers: { 'X-Artifact-Template': hash } },
    )
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(template)).mockResolvedValueOnce(response('b'.repeat(64))))
    await viewer.setProps({ reloadToken: 2 })
    await flushPromises()
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ciao:update', data: { price: 15 } })
    expect(viewer.get('iframe').element).toBe(frame)
    await viewer.setProps({ reloadToken: 3 })
    await flushPromises()
    expect(viewer.get('iframe').element).not.toBe(frame)
    expect(port.close).toHaveBeenCalledOnce()
    expect(port.postMessage).toHaveBeenCalledOnce()
    viewer.unmount()
  })

  it('drops a late response and an open request when switching artifacts', async () => {
    const { viewer, post, send } = setup()
    const port = { postMessage: vi.fn(), close: vi.fn() }
    await post({ type: 'ciao:subscribe', template }, [port as unknown as MessagePort])
    await post(request)
    let resolve!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(done => { resolve = done })))
    await viewer.setProps({ reloadToken: 2 })
    await viewer.setProps({ filePath: 'Artifacts/active/other/index.html' })
    resolve(new Response('<script type="application/json" id="artifact-data">42</script>', {
      headers: { 'X-Artifact-Template': template },
    }))
    await flushPromises()
    expect(viewer.find('textarea').exists()).toBe(false)
    expect(viewer.get('iframe').attributes('src')).toContain('other')
    expect(port.close).toHaveBeenCalledOnce()
    expect(port.postMessage).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    viewer.unmount()
  })
})
