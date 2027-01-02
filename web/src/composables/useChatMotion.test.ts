// @vitest-environment jsdom
import { effectScope, nextTick, reactive, shallowRef } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { useChatMotion } from './useChatMotion'

afterEach(() => vi.unstubAllGlobals())

function setup() {
  const panel = document.createElement('div')
  panel.innerHTML = `
    <div class="trace-block live"><button class="trace-summary"></button></div>
    <div class="question-form-card"></div>
    <div class="queued-list"><span data-queue-id="old"></span><span data-queue-id="new"></span></div>
    <div class="pending-attachments"><span data-upload-id="image-1"></span><span data-upload-id="file-1"></span></div>
    <div><div class="message" data-msg-role="assistant"></div><div class="answer-outputs--footer"></div></div>
    <div class="reply-choices"></div>`
  const played: string[] = []
  for (const el of panel.querySelectorAll<HTMLElement>('*')) {
    el.animate = () => {
      played.push(el.dataset.queueId ?? el.dataset.uploadId ?? el.className)
      return { cancel() {} } as Animation
    }
  }
  const view = reactive({
    chat: { chat_id: 'a' }, messageHistoryLoading: false, isStreaming: false,
    currentQueued: [{ id: 'old' }], pendingFiles: [], pendingImages: [], currentStreamingText: '',
  })
  const state = reactive({
    question: false, stalled: false, liveOpen: false, revision: '',
    uploads: [{ id: 1, image: null }] as { id: number; image?: null }[],
  })
  const scope = effectScope()
  scope.run(() => useChatMotion(shallowRef(panel), view, () => state))
  return { view, state, played, scope, panel }
}

it('reveals only new items and settled controls, skipping streaming updates and repeated revisions', async () => {
  const { view, state, played, scope, panel } = setup()
  const output = panel.querySelector('.answer-outputs--footer')!
  const row = output.parentElement!
  output.remove()
  view.isStreaming = true
  await nextTick()
  view.currentStreamingText = 'growing'
  view.currentQueued.push({ id: 'new' })
  state.uploads.push({ id: 1 })
  await nextTick()
  view.currentQueued = [...view.currentQueued]
  state.question = true
  await nextTick()
  row.append(output)
  view.isStreaming = false
  await nextTick()
  state.revision = 'v1'
  await nextTick()
  state.revision = ''
  await nextTick()
  state.revision = 'v1'
  await nextTick()
  expect(played).toEqual(['trace-summary', 'new', 'file-1', 'question-form-card', 'answer-outputs--footer', 'reply-choices'])
  scope.stop()
})

it('leaves an existing output alone if work stops without an answer', async () => {
  const { view, played, scope } = setup()
  view.isStreaming = true
  await nextTick()
  view.isStreaming = false
  await nextTick()
  expect(played).toEqual(['trace-summary'])
  scope.stop()
})

it('skips first paint, history, changed panes and reduced motion', async () => {
  const { view, state, played, scope } = setup()
  view.messageHistoryLoading = true
  await nextTick()
  view.isStreaming = true
  view.messageHistoryLoading = false
  await nextTick()
  view.chat.chat_id = 'b'
  view.isStreaming = false
  await nextTick()
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  view.isStreaming = true
  state.question = true
  await nextTick()
  expect(played).toEqual([])
  scope.stop()
})
