// @vitest-environment jsdom
//
// The point of this file: every assertion below runs against the composable
// alone. Nothing here mounts ChatPanel, creates a Pinia store or a router —
// the composer's draft, prompt-history recall, textarea sizing and the
// attachment paths are all reachable from plain refs and a stub store.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, watch } from 'vue'
import { useChatComposer, type ComposerAttachmentStore } from './useChatComposer'
import { compactImageRefs } from './useComposerInputs'
import { needsImageReview, recordSentPrompt, readChatDraft, writeChatDraft } from '../lib/chatDrafts'
import type { FormPoster, ImageUploadResult, UploadProgressHandler } from '../lib/chatAttachments'

const CHAT_ID = 'chat-1'

function uploaded(...refs: string[]): ImageUploadResult {
  return { refs, files: [], failures: [], notices: [] }
}

function makeStore() {
  const staged = ref<string[]>([])
  return {
    uploadImagesUnstaged: vi.fn(async (_chatId: string, _files: File[], _onProgress?: UploadProgressHandler) => uploaded()),
    stageImageUpload: vi.fn((_id: string, result: ImageUploadResult) => { staged.value.push(...result.refs) }),
    addPendingImageRefs: vi.fn(),
    removePendingImage: vi.fn((_id: string, index: number) => { staged.value.splice(index, 1) }),
    pendingImagesFor: vi.fn((_chatId: string) => staged.value),
    addPendingFiles: vi.fn(),
    removePendingFile: vi.fn(),
    pushErrorToast: vi.fn(),
    pushUploadNotice: vi.fn(),
    pushToast: vi.fn(),
  } satisfies ComposerAttachmentStore & Record<string, unknown>
}

function attachTextarea(
  composer: { input: { value: HTMLTextAreaElement | undefined } },
  value = '',
  { tall = false }: { tall?: boolean } = {},
): HTMLTextAreaElement {
  const bar = document.createElement('div')
  bar.className = tall ? 'input-bar tall' : 'input-bar'
  const el = document.createElement('textarea')
  el.value = value
  el.selectionStart = value.length
  el.selectionEnd = value.length
  bar.appendChild(el)
  document.body.appendChild(bar)
  composer.input.value = el
  return el
}

/** jsdom always reports scrollHeight 0; pin it so the sizing rules are testable. */
function pinScrollHeight(el: HTMLTextAreaElement, px: number): void {
  Object.defineProperty(el, 'scrollHeight', { value: px, configurable: true })
}

function makeComposer(overrides: Partial<Parameters<typeof useChatComposer>[0]> = {}) {
  const store = overrides.store ?? makeStore()
  const composer = useChatComposer({
    draftChatId: CHAT_ID,
    chatId: CHAT_ID,
    projectId: 'project-1',
    workspace: 'personal',
    vaultFolder: 'memory-vault/personal/Projects/One',
    ...overrides,
    store,
  })
  return { composer, store: store as ReturnType<typeof makeStore> }
}

function keyEvent(key: string): KeyboardEvent {
  return new KeyboardEvent('keydown', { key, cancelable: true })
}

beforeEach(() => {
  localStorage.clear()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('useChatComposer draft ownership', () => {
  it('restores the stored draft and writes every keystroke back synchronously', () => {
    writeChatDraft(CHAT_ID, 'half typed')
    const { composer } = makeComposer()

    expect(composer.draft.value).toBe('half typed')

    composer.draft.value = 'half typed more'
    // `flush: 'sync'` — no await: switching chats right after a keystroke
    // must not be able to outrun the write.
    expect(readChatDraft(CHAT_ID)).toBe('half typed more')
  })

  it('tags the persisted draft with the project and workspace it was typed in', () => {
    const { composer } = makeComposer()
    composer.draft.value = 'note to self'

    const stored = JSON.parse(localStorage.getItem('ciao-chat-drafts') || '{}')
    expect(stored[CHAT_ID]).toMatchObject({
      text: 'note to self',
      projectId: 'project-1',
      workspace: 'personal',
    })
  })

  it('clears the draft and its stored copy once a send is accepted', () => {
    const { composer } = makeComposer()
    composer.draft.value = 'sent text'

    composer.clearDraft(CHAT_ID)

    expect(composer.draft.value).toBe('')
    expect(readChatDraft(CHAT_ID)).toBe('')
  })
})

describe('useChatComposer prompt history', () => {
  beforeEach(() => {
    recordSentPrompt(CHAT_ID, 'first prompt')
    recordSentPrompt(CHAT_ID, 'second prompt')
  })

  it('walks the session history on ArrowUp and restores the draft on ArrowDown', async () => {
    const { composer } = makeComposer()
    attachTextarea(composer)

    const up = keyEvent('ArrowUp')
    expect(composer.handlePromptHistoryKey(up)).toBe(true)
    expect(up.defaultPrevented).toBe(true)
    expect(composer.draft.value).toBe('second prompt')

    expect(composer.handlePromptHistoryKey(keyEvent('ArrowUp'))).toBe(true)
    expect(composer.draft.value).toBe('first prompt')

    expect(composer.handlePromptHistoryKey(keyEvent('ArrowDown'))).toBe(true)
    expect(composer.draft.value).toBe('second prompt')

    expect(composer.handlePromptHistoryKey(keyEvent('ArrowDown'))).toBe(true)
    expect(composer.draft.value).toBe('')
    await nextTick()
  })

  it('leaves the arrows alone while a prompt is being edited', () => {
    const { composer } = makeComposer()
    composer.draft.value = 'mid-edit'

    expect(composer.handlePromptHistoryKey(keyEvent('ArrowUp'))).toBe(false)
    expect(composer.handlePromptHistoryKey(keyEvent('ArrowDown'))).toBe(false)
    expect(composer.draft.value).toBe('mid-edit')
  })

  it('declines keys that are not the recall arrows', () => {
    const { composer } = makeComposer()
    expect(composer.handlePromptHistoryKey(keyEvent('Enter'))).toBe(false)
  })

  it('persists the draft that recall replaced, not the recalled prompt', () => {
    const { composer } = makeComposer()
    attachTextarea(composer)

    // Recall only starts from an empty composer, so what it displaces is the
    // empty draft — persisting the recalled prompt instead would turn a
    // glance at history into an unsent message on the next open.
    composer.handlePromptHistoryKey(keyEvent('ArrowUp'))
    expect(composer.draft.value).toBe('second prompt')

    composer.persistDraft()
    expect(readChatDraft(CHAT_ID)).toBe('')
  })
})

describe('useChatComposer textarea sizing', () => {
  it('floors the height at the 44px touch target and caps it at 200px', () => {
    const { composer } = makeComposer()
    const el = attachTextarea(composer, 'draft')

    pinScrollHeight(el, 18)
    composer.autoResize()
    expect(el.style.height).toBe('44px')

    pinScrollHeight(el, 900)
    composer.autoResize()
    expect(el.style.height).toBe('200px')
  })

  it('re-fits the height when the draft changes without typing (an inserted [Image N])', async () => {
    const { composer } = makeComposer()
    const el = attachTextarea(composer, 'Check these questions about the code mode')
    pinScrollHeight(el, 44)
    composer.autoResize()
    expect(el.style.height).toBe('44px')

    // The token wraps the prompt onto a second line; no input event fires.
    pinScrollHeight(el, 70)
    composer.insertTextAtCursor('[Image 1]')
    await nextTick()
    await nextTick()
    expect(el.style.height).toBe('70px')
  })

  it('shrinks back and drops the tall bar when the draft is cleared after a send', async () => {
    const { composer } = makeComposer()
    const el = attachTextarea(composer, 'long', { tall: true })
    const bar = el.parentElement as HTMLElement
    pinScrollHeight(el, 150)
    composer.draft.value = 'a long prompt'
    await nextTick()
    expect(bar.classList.contains('tall')).toBe(true)
    // Model the DOM update from v-model and WebKit's wrapped placeholder.
    el.value = ''
    pinScrollHeight(el, 250)
    composer.draft.value = ''
    await nextTick()
    expect(el.style.height).toBe('auto')
    expect(bar.classList.contains('tall')).toBe(false)
  })

  it('applies hysteresis to the tall input bar so the buttons cannot flicker', () => {
    const { composer } = makeComposer()
    const el = attachTextarea(composer, 'draft')
    const bar = el.parentElement as HTMLElement

    pinScrollHeight(el, 100)
    composer.autoResize()
    expect(bar.classList.contains('tall')).toBe(false)

    pinScrollHeight(el, 120)
    composer.autoResize()
    expect(bar.classList.contains('tall')).toBe(true)

    // Between the two thresholds: stays tall.
    pinScrollHeight(el, 100)
    composer.autoResize()
    expect(bar.classList.contains('tall')).toBe(true)

    pinScrollHeight(el, 60)
    composer.autoResize()
    expect(bar.classList.contains('tall')).toBe(false)
  })
})

describe('useChatComposer cursor insertion', () => {
  it('inserts at the caret with a separating space and leaves the caret after the token', async () => {
    const { composer } = makeComposer()
    const el = attachTextarea(composer, 'look at')
    composer.draft.value = 'look at'

    composer.insertTextAtCursor('`/tmp/a.md`')
    expect(composer.draft.value).toBe('look at `/tmp/a.md` ')

    // v-model would have pushed the new text into the element by now; the
    // caret is restored on the following tick.
    el.value = composer.draft.value
    await nextTick()
    expect(el.selectionStart).toBe(composer.draft.value.length)
  })

  it('does not add a leading space at the start of an empty draft', () => {
    const { composer } = makeComposer()
    attachTextarea(composer, '')

    composer.insertTextAtCursor('`/tmp/a.md`')
    expect(composer.draft.value).toBe('`/tmp/a.md` ')
  })

})

describe('useChatComposer attachments', () => {
  function imageFile(name = 'shot.png'): File {
    return new File([new Uint8Array([1])], name, { type: 'image/png' })
  }

  function textFile(name: string, path?: string): File {
    const file = new File(['hello'], name, { type: 'text/plain' })
    if (path) Object.defineProperty(file, 'path', { value: path })
    return file
  }

  function dropEvent(files: File[]): DragEvent {
    const event = new Event('drop') as DragEvent
    Object.defineProperty(event, 'dataTransfer', {
      value: { items: [], files },
    })
    return event
  }

  function jsonResponse(body: unknown, ok = true): Response {
    return { ok, status: ok ? 200 : 500, json: async () => body } as Response
  }

  /** A stub for the XHR poster: resolves 200 with the given body. */
  function fakePostForm(body: unknown) {
    return vi.fn<FormPoster>(async () => ({ status: 200, body }))
  }

  function pickerInput(files: File[]): HTMLInputElement {
    const input = document.createElement('input')
    input.type = 'file'
    Object.defineProperty(input, 'files', { value: files, configurable: true })
    return input
  }

  it('uploads pasted images and stops the browser inserting them itself', async () => {
    const { composer, store } = makeComposer()
    const file = imageFile()
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { items: [{ type: 'image/png', getAsFile: () => file }] },
    } as unknown as ClipboardEvent

    await composer.handlePaste(event)

    expect(event.preventDefault).toHaveBeenCalled()
    expect(store.uploadImagesUnstaged).toHaveBeenCalledWith(CHAT_ID, [file], expect.any(Function))
  })

  it('ignores a paste that carries no image', async () => {
    const { composer, store } = makeComposer()
    const event = {
      preventDefault: vi.fn(),
      clipboardData: { items: [{ type: 'text/plain', getAsFile: () => null }] },
    } as unknown as ClipboardEvent

    await composer.handlePaste(event)

    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(store.uploadImagesUnstaged).not.toHaveBeenCalled()
  })

  it('drops an image straight into the pending uploads', async () => {
    const { composer, store } = makeComposer()
    attachTextarea(composer, '')
    const file = imageFile()

    await composer.handleDrop(dropEvent([file]))

    expect(store.uploadImagesUnstaged).toHaveBeenCalledWith(CHAT_ID, [file], expect.any(Function))
    expect(composer.draft.value).toBe('')
    expect(composer.dragOver.value).toBe(false)
  })

  it('uploads a dropped file and stages it as a file chip', async () => {
    const ref = `drop_${'a'.repeat(32)}`
    const postForm = fakePostForm({ file_refs: [{ ref, name: 'notes.md' }] })
    const { composer, store } = makeComposer({ postForm })
    attachTextarea(composer, '')

    await composer.handleDrop(dropEvent([textFile('notes.md', '/Users/me/notes.md')]))

    expect(postForm.mock.calls[0][0]).toContain(`/api/chats/${CHAT_ID}/attachments`)
    expect(store.addPendingFiles).toHaveBeenCalledWith(CHAT_ID, [{ ref, name: 'notes.md' }])
    expect(composer.draft.value).toBe('')
  })

  it('uploads a dropped file instead of exposing a browser path', async () => {
    const ref = `drop_${'b'.repeat(32)}`
    const postForm = fakePostForm({ file_refs: [{ ref, name: 'notes.md' }] })
    const { composer, store } = makeComposer({ postForm })
    attachTextarea(composer, '')

    await composer.handleDrop(dropEvent([textFile('notes.md', '/Users/me/notes.md')]))

    expect(postForm.mock.calls[0][0]).toContain(`/api/chats/${CHAT_ID}/attachments`)
    expect(composer.draft.value).not.toContain('/Users/me')
    expect(store.addPendingFiles).toHaveBeenCalledWith(CHAT_ID, [{ ref, name: 'notes.md' }])
  })

  it('reports an upload the project has no folder for', async () => {
    const postForm = fakePostForm({ file_refs: [] })
    const { composer, store } = makeComposer({ postForm, vaultFolder: undefined })
    attachTextarea(composer, '')

    await composer.handleDrop(dropEvent([textFile('notes.md')]))

    expect(store.pushErrorToast).toHaveBeenCalledWith(
      'Could not attach file',
      'This project has no folder for uploaded files.',
    )
    expect(postForm).not.toHaveBeenCalled()
    expect(composer.uploads.value).toEqual([])
    expect(composer.draft.value).toBe('')
  })

  it('imports a native desktop drop as staged files plus pending image refs', async () => {
    const ref = `drop_${'c'.repeat(32)}`
    const fetchImpl = vi.fn(async () => jsonResponse({
      file_refs: [{ ref, name: 'a.pdf' }],
      image_refs: ['img-1'],
    })) as unknown as typeof fetch
    const { composer, store } = makeComposer({ fetchImpl })
    attachTextarea(composer, '')

    composer.handleNativeFileDragEnter()
    expect(composer.dragOver.value).toBe(true)

    composer.handleNativeFileDrop(new CustomEvent('ciao:native-file-drop', {
      detail: { grantId: 'grant-1' },
    }))
    await vi.waitFor(() => expect(store.addPendingImageRefs).toHaveBeenCalled())

    expect(composer.draft.value).toBe('')
    expect(store.addPendingFiles).toHaveBeenCalledWith(CHAT_ID, [{ ref, name: 'a.pdf' }])
    expect(store.addPendingImageRefs).toHaveBeenCalledWith(CHAT_ID, ['img-1'])
    expect(composer.dragOver.value).toBe(false)
  })

  it('tells the user when a native drop kept a HEIC photo as a file', async () => {
    const ref = `drop_${'d'.repeat(32)}`
    const notice = { filename: 'IMG_1.HEIC', message: 'The agent can read it by path but cannot see it as an image: no converter.' }
    const fetchImpl = vi.fn(async () => jsonResponse({
      file_refs: [{ ref, name: 'IMG_1.HEIC' }], image_refs: [], errors: [], notices: [notice],
    })) as unknown as typeof fetch
    const { composer, store } = makeComposer({ fetchImpl })

    composer.handleNativeFileDrop(new CustomEvent('ciao:native-file-drop', { detail: { grantId: 'grant-1' } }))
    await vi.waitFor(() => expect(store.pushUploadNotice).toHaveBeenCalled())

    expect(store.pushUploadNotice).toHaveBeenCalledWith(notice)
    expect(store.pushErrorToast).not.toHaveBeenCalled()
    expect(store.addPendingFiles).toHaveBeenCalledWith(CHAT_ID, [{ ref, name: 'IMG_1.HEIC' }])
  })

  describe('use in place', () => {
    const GRANT = '0f8fad5b-d9cb-469f-a165-70867728950e'
    function nativeHost(reply: unknown) {
      const postMessage = vi.fn(async (_body: unknown) => reply)
      return { postMessage, hostWindow: { location: { hostname: '127.0.0.1' }, webkit: { messageHandlers: { ciaobotNativeDrop: { postMessage } } } } }
    }

    it('turns a drop on the in-place zone into path references, never an upload or a toast', async () => {
      const ref = `drop_${'e'.repeat(32)}`
      const { postMessage, hostWindow } = nativeHost({ grantId: GRANT, names: ['data/'] })
      const fetchImpl = vi.fn(async () => jsonResponse({
        file_refs: [{ ref, name: 'data/', path: '/fixtures/data set', kind: 'folder', outside: true },
          { ref, name: 'notes.md', path: '/fixtures/notes.md' }], errors: [{ filename: 'missing', error: 'not found' }],
      })) as unknown as typeof fetch
      const postForm = fakePostForm({ file_refs: [] })
      const { composer, store } = makeComposer({ fetchImpl, postForm, hostWindow })
      expect(composer.dropHost).toBe('native')
      composer.draft.value = 'Read this please'
      const el = attachTextarea(composer, composer.draft.value)
      el.setSelectionRange(5, 9)

      await composer.handleDrop(dropEvent([textFile('data')]), 'in-place')

      expect(postMessage).toHaveBeenCalledWith({ op: 'grant' })
      expect(postForm).not.toHaveBeenCalled()
      const [, init] = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]
      expect(JSON.parse(init.body as string)).toMatchObject({ grant_id: GRANT, chat_id: CHAT_ID, mode: 'in_place' })
      expect(composer.draft.value).toBe('Read `/fixtures/data set` `/fixtures/notes.md` please')
      expect(store.pushErrorToast).toHaveBeenCalledWith('Could not use missing', 'not found', { noFix: true })
      expect(store.addPendingFiles).not.toHaveBeenCalled()
      expect(store.pushToast).not.toHaveBeenCalled()
    })

    it.each([true, false])('delivers a late picker to its original draft (reopened: %s)', async reopened => {
      let finish!: (reply: { grantId: string; names: string[] }) => void
      const grant = new Promise(resolve => { finish = resolve })
      const liveId = ref(CHAT_ID)
      const { hostWindow } = nativeHost(grant)
      const fetchImpl = vi.fn(async () => jsonResponse({ file_refs: [{ path: '/fixtures/a.txt' }] }))
      const first = effectScope()
      const { composer } = first.run(() => makeComposer({ chatId: liveId, hostWindow, fetchImpl }))!
      composer.draft.value = 'A Z'
      const el = attachTextarea(composer, composer.draft.value)
      el.setSelectionRange(2, 2)
      const pending = composer.pickInPlace()
      first.stop()
      liveId.value = 'other'
      writeChatDraft('other', 'unrelated')
      const second = effectScope()
      const active = reopened ? second.run(() => makeComposer())?.composer : undefined
      if (active) {
        expect(active.inPlacePending.value).toBe(1)
        active.draft.value = 'newer text'
      }
      finish({ grantId: GRANT, names: ['a.txt'] })
      await pending
      expect(JSON.parse((fetchImpl.mock.calls as unknown as [string, RequestInit][])[0][1].body as string).chat_id).toBe(CHAT_ID)
      expect(readChatDraft(CHAT_ID)).toBe(reopened ? 'newer text `/fixtures/a.txt` ' : 'A `/fixtures/a.txt` Z')
      if (active) {
        expect(active.draft.value).toBe(readChatDraft(CHAT_ID))
        expect(active.inPlacePending.value).toBe(0)
      }
      expect(readChatDraft('other')).toBe('unrelated')
      second.stop()
    })

    it('reports a missing validated path instead of inserting a display name', async () => {
      const ref = `drop_${'f'.repeat(32)}`
      const { hostWindow } = nativeHost({ grantId: GRANT, names: ['notes.md'] })
      const fetchImpl = vi.fn(async () => jsonResponse({ file_refs: [{ ref, name: 'notes.md', outside: false }] })) as unknown as typeof fetch
      const { composer, store } = makeComposer({ fetchImpl, hostWindow })

      await composer.handleDrop(dropEvent([textFile('notes.md')]), 'in-place')

      expect(store.addPendingFiles).not.toHaveBeenCalled()
      expect(store.pushErrorToast).toHaveBeenCalledWith('Could not use notes.md', expect.any(String), { noFix: true })
      expect(store.pushToast).not.toHaveBeenCalled()
    })

    it('never uploads a late release after the in-place hint expires', async () => {
      const { postMessage, hostWindow } = nativeHost(null)
      const postForm = fakePostForm({ file_refs: [] })
      const { composer, store } = makeComposer({ postForm, hostWindow })
      vi.useFakeTimers()
      try {
        composer.handleNativeFileDragEnter()
        composer.hoverZone.value = 'in-place'
        vi.advanceTimersByTime(3000)
        await composer.handleDrop(dropEvent([textFile('notes.md')]))
        expect(postMessage).toHaveBeenCalledWith({ op: 'clear' })
        expect(postForm).not.toHaveBeenCalled()
        expect(store.pushErrorToast).toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('attaches a copy for a drop outside both zones, and tells the app to forget the drop', async () => {
      const { postMessage, hostWindow } = nativeHost(null)
      const postForm = fakePostForm({ file_refs: [] })
      const { composer } = makeComposer({ postForm, hostWindow })

      await composer.handleDrop(dropEvent([textFile('notes.md')]), null)

      expect(postMessage).toHaveBeenCalledTimes(1)
      expect(postMessage).toHaveBeenCalledWith({ op: 'clear' })
      expect(postForm).toHaveBeenCalled()
    })

    it('inserts the validated path and warns about a secrets folder', async () => {
      const ref = `drop_${'b'.repeat(32)}`
      const { hostWindow } = nativeHost({ grantId: GRANT, names: ['id_ed25519'] })
      const fetchImpl = vi.fn(async () => jsonResponse({
        file_refs: [{ ref, name: 'id_ed25519', outside: true, sensitive: true, path: '/Users/me/.ssh/id_ed25519' }],
      })) as unknown as typeof fetch
      const { composer, store } = makeComposer({ fetchImpl, hostWindow })

      await composer.handleDrop(dropEvent([textFile('id_ed25519')]), 'in-place')

      expect(composer.draft.value).toBe('`/Users/me/.ssh/id_ed25519` ')
      expect(store.addPendingFiles).not.toHaveBeenCalled()
      expect(store.pushToast).toHaveBeenCalledTimes(1)
      expect(store.pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'id_ed25519 is in a folder that holds secrets' }))
    })

    it('never asks for a grant where the app is not the host', async () => {
      const postForm = fakePostForm({ file_refs: [] })
      const fetchImpl = vi.fn() as unknown as typeof fetch
      const { composer } = makeComposer({ postForm, fetchImpl, hostWindow: { location: { hostname: '127.0.0.1' } } })
      expect(composer.dropHost).toBe('loopback')

      await composer.handleDrop(dropEvent([textFile('notes.md')]), 'in-place')
      await composer.pickInPlace()

      expect(fetchImpl).not.toHaveBeenCalled()
      expect(postForm).toHaveBeenCalled()
    })

    it('reports a drop the app did not see', async () => {
      const { hostWindow } = nativeHost(null)
      const fetchImpl = vi.fn() as unknown as typeof fetch
      const { composer, store } = makeComposer({ fetchImpl, hostWindow })

      await composer.handleDrop(dropEvent([textFile('notes.md')]), 'in-place')

      expect(fetchImpl).not.toHaveBeenCalled()
      expect(store.pushErrorToast).toHaveBeenCalledWith('Could not use the file in place', 'The app did not see the dropped files. Drop them again.')
    })

    it('picks files in the app panel, and a cancelled panel is silent', async () => {
      const ref = `drop_${'a'.repeat(32)}`
      const picked = nativeHost({ grantId: GRANT, names: ['a.txt'] })
      const fetchImpl = vi.fn(async () => jsonResponse({ file_refs: [{ ref, name: 'a.txt', path: '/fixtures/a.txt', outside: false }] })) as unknown as typeof fetch
      const first = makeComposer({ fetchImpl, hostWindow: picked.hostWindow })
      await first.composer.pickInPlace()
      expect(picked.postMessage).toHaveBeenCalledWith({ op: 'pick' })
      expect(first.composer.draft.value).toBe('`/fixtures/a.txt` ')
      expect(first.store.addPendingFiles).not.toHaveBeenCalled()

      const cancelled = nativeHost(null)
      const second = makeComposer({ fetchImpl: vi.fn() as unknown as typeof fetch, hostWindow: cancelled.hostWindow })
      await second.composer.pickInPlace()
      expect(second.store.pushErrorToast).not.toHaveBeenCalled()
      expect(second.store.addPendingFiles).not.toHaveBeenCalled()
    })

    it('shows per-file refusals from the engine', async () => {
      const { hostWindow } = nativeHost({ grantId: GRANT, names: ['bad'] })
      const fetchImpl = vi.fn(async () => jsonResponse({
        file_refs: [], errors: [{ filename: 'bad', error: 'only files and folders can be used where they are' }],
      })) as unknown as typeof fetch
      const { composer, store } = makeComposer({ fetchImpl, hostWindow })

      await composer.handleDrop(dropEvent([textFile('bad')]), 'in-place')

      expect(store.pushErrorToast).toHaveBeenCalledWith('Could not use bad', 'only files and folders can be used where they are', { noFix: true })
    })
  })

  it('uploads a picked HEIC photo with an empty type as an image, not a document', async () => {
    const postForm = fakePostForm({ file_refs: [] })
    const { composer, store } = makeComposer({ postForm })
    attachTextarea(composer, '')
    const photo = new File([new Uint8Array([1])], 'IMG_0001.HEIC', { type: '' })

    await composer.handleFileSelect({ target: pickerInput([photo]) } as unknown as Event)

    expect(store.uploadImagesUnstaged).toHaveBeenCalledWith(CHAT_ID, [photo], expect.any(Function))
    expect(postForm).not.toHaveBeenCalled()
  })

  it('surfaces a native drop that arrived without a grant', async () => {
    const { composer, store } = makeComposer()

    composer.handleNativeFileDrop(new CustomEvent('ciao:native-file-drop', { detail: {} }))
    await vi.waitFor(() => expect(store.pushErrorToast).toHaveBeenCalled())

    expect(store.pushErrorToast).toHaveBeenCalledWith(
      'Could not attach file',
      'The native file-drop grant was missing.',
    )
  })

  it('clears the drag overlay when the native drag leaves', () => {
    const { composer } = makeComposer()
    composer.handleNativeFileDragEnter()
    composer.handleNativeFileDragLeave()
    expect(composer.dragOver.value).toBe(false)
  })

  it('uploads picked images and resets the file input so the same file can be picked twice', async () => {
    const { composer, store } = makeComposer()
    const file = imageFile()
    const input = document.createElement('input')
    input.type = 'file'
    Object.defineProperty(input, 'files', { value: [file], configurable: true })

    await composer.handleFileSelect({ target: input } as unknown as Event)

    expect(store.uploadImagesUnstaged).toHaveBeenCalledWith(CHAT_ID, [file], expect.any(Function))
    expect(input.value).toBe('')
  })

  it('forwards a pending-image removal to the store', () => {
    const { composer, store } = makeComposer()
    composer.removePendingImage(2)
    expect(store.removePendingImage).toHaveBeenCalledWith(CHAT_ID, 2)
  })

  it.each(['finder', 'picker'])('holds manual references for review after the first %s image falls back without disturbing later edits', async source => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { composer, store } = makeComposer({ fetchImpl: async () => {
      await gate
      return jsonResponse({ image_refs: ['b'], image_source_indices: [2], file_refs: [{ ref: `drop_${'c'.repeat(32)}`, name: 'a.heic' }] })
    } })
    const el = attachTextarea(composer, 'Check here')
    composer.draft.value = el.value
    el.setSelectionRange(6, 10)
    store.uploadImagesUnstaged.mockImplementationOnce(async () => {
      await gate
      return { ...uploaded('b'), imageSourceIndices: [1], failures: [{ filename: 'a.heic', error: 'refused' }] }
    })
    if (source === 'finder') composer.handleNativeFileDrop(new CustomEvent('ciao:native-file-drop', {
      detail: { grantId: 'g', names: ['a.heic', 'doc.pdf', 'b.png'] },
    }))
    else void composer.handleDrop(dropEvent([imageFile('a.heic'), imageFile('b.png')]))
    expect(el.value).toBe('Check [Image 1] [Image 2] here')
    composer.draft.value = el.value = 'Use [Image 2] here, keep [Image 99]'
    el.setSelectionRange(14, 18, 'backward')
    release()
    await vi.waitFor(() => expect(composer.uploads.value).toHaveLength(0))
    expect(composer.draft.value).toBe('Use [Image 2] here, keep [Image 99]')
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('here')
    expect(el.selectionDirection).toBe('backward')
    expect(composer.reviewImages.value).toBe(true)
    expect(needsImageReview(CHAT_ID)).toBe(true)
  })

  it.each([
    'Explain the literal [Image 1] syntax',
    'Explain [Image 1] and [Image 1] again',
  ])('preserves existing literal tokens on failure: %s', async text => {
    const { composer, store } = makeComposer()
    composer.draft.value = text
    attachTextarea(composer, text)
    store.uploadImagesUnstaged.mockRejectedValueOnce(new Error('offline'))
    await composer.handleDrop(dropEvent([imageFile()]))
    expect(composer.draft.value).toBe(text)
    expect(readChatDraft(CHAT_ID)).toBe(text)
  })

  it.each(['[Image 2]', '[Image 02]'])('never renumbers a user-written literal %s after a refusal', async literal => {
    const { composer, store } = makeComposer()
    const el = attachTextarea(composer)
    store.uploadImagesUnstaged.mockResolvedValueOnce({ ...uploaded('b'), imageSourceIndices: [1] })
    const pending = composer.handleDrop(dropEvent([imageFile(), imageFile()]))
    expect(el.value).toBe('[Image 1] [Image 2] ')
    const text = `Explain the literal ${literal} syntax`
    el.value = composer.draft.value = text
    await pending
    expect(composer.draft.value).toBe(text)
    expect(readChatDraft(CHAT_ID)).toBe(text)
    expect(composer.reviewImages.value).toBe(true)
  })

  it('preserves ambiguous duplicates typed during an upload and requires review', async () => {
    const { composer, store } = makeComposer()
    const el = attachTextarea(composer)
    store.uploadImagesUnstaged.mockResolvedValueOnce({ ...uploaded('b'), imageSourceIndices: [1] })
    const pending = composer.handleDrop(dropEvent([imageFile(), imageFile()]))
    const text = 'Literal [Image 1] and [Image 1] vs [Image 2]'
    el.value = composer.draft.value = text
    await pending
    expect(composer.draft.value).toBe(text)
    expect(composer.reviewImages.value).toBe(true)
  })

  it('writes each uploaded image reference into the prompt', async () => {
    const { composer, store } = makeComposer()
    composer.draft.value = 'look at'
    const el = attachTextarea(composer, 'look at')
    store.uploadImagesUnstaged.mockResolvedValueOnce(uploaded('b', 'c'))
    store.pendingImagesFor(CHAT_ID).push('a')
    const input = document.createElement('input')
    input.type = 'file'
    Object.defineProperty(input, 'files', { value: [imageFile(), imageFile()], configurable: true })

    await composer.handleFileSelect({ target: input } as unknown as Event)

    expect(composer.draft.value).toBe('look at [Image 2] [Image 3] ')
    el.parentElement?.remove()
  })

  it('keeps the draft and writes no reference for an image the engine refused', async () => {
    const { composer, store } = makeComposer()
    composer.draft.value = 'compare'
    const el = attachTextarea(composer, 'compare')
    // The engine stored the first image and refused the second (the store
    // names it in an error toast); only the stored one gets a reference.
    store.uploadImagesUnstaged.mockResolvedValueOnce({ ...uploaded('a'), imageSourceIndices: [0] })

    await composer.handleFileSelect({ target: pickerInput([imageFile('ok.png'), imageFile('huge.png')]) } as unknown as Event)

    expect(composer.draft.value).toBe('compare [Image 1] ')
    expect(composer.uploads.value).toEqual([])
    el.parentElement?.remove()
  })

  it('reserves the reference only in the originating chat before switching', async () => {
    let live = CHAT_ID
    const { composer, store } = makeComposer({ chatId: () => live })
    attachTextarea(composer, '')
    store.uploadImagesUnstaged.mockImplementationOnce(async () => { live = 'other-chat'; return uploaded('a') })
    const input = document.createElement('input')
    input.type = 'file'
    Object.defineProperty(input, 'files', { value: [imageFile()], configurable: true })

    await composer.handleFileSelect({ target: input } as unknown as Event)

    expect(readChatDraft(CHAT_ID)).toBe('[Image 1] ')
    expect(readChatDraft('other-chat')).toBe('')
  })

  it('does not move focus into an unfocused prompt when an upload lands', async () => {
    const { composer, store } = makeComposer()
    const el = attachTextarea(composer, '')
    const other = document.createElement('button')
    document.body.appendChild(other)
    other.focus()
    store.uploadImagesUnstaged.mockResolvedValueOnce(uploaded('a'))
    const input = document.createElement('input')
    input.type = 'file'
    Object.defineProperty(input, 'files', { value: [imageFile()], configurable: true })

    await composer.handleFileSelect({ target: input } as unknown as Event)
    await nextTick()

    expect(composer.draft.value).toBe('[Image 1] ')
    expect(document.activeElement).toBe(other)
    other.remove(); el.parentElement?.remove()
  })

  it('removing an image preserves manually entered references for review', () => {
    const { composer, store } = makeComposer()
    composer.draft.value = 'see [Image 1] vs [Image 2] and [Image 3]'
    store.pendingImagesFor(CHAT_ID).push('a', 'b', 'c')
    composer.removePendingImage(1)
    expect(store.removePendingImage).toHaveBeenCalledWith(CHAT_ID, 1)
    expect(composer.draft.value).toBe('see [Image 1] vs [Image 2] and [Image 3]')
    expect(composer.reviewImages.value).toBe(true)
  })

  it('compacts only references within the reserved range', () => {
    expect(compactImageRefs('[Image 1] hi', 1, [0], 1)).toBe('hi')
    expect(compactImageRefs('[Image 1] [Image 2]', 3, [0], 3)).toBe('[Image 1] [Image 2]')
    expect(compactImageRefs('a [Image 12] b [Image 13]', 2, [0], 12)).toBe('a [Image 11] b [Image 13]')
  })

  it('forwards a pending-file removal to the store', () => {
    const { composer, store } = makeComposer()
    composer.removePendingFile(1)
    expect(store.removePendingFile).toHaveBeenCalledWith(CHAT_ID, 1)
  })

  it('tracks an upload\'s progress until it settles', async () => {
    const { composer, store } = makeComposer()
    let finish!: (result: ImageUploadResult) => void
    store.uploadImagesUnstaged.mockImplementation((_chatId, _files, onProgress) => {
      onProgress?.(50, 100)
      return new Promise<ImageUploadResult>((resolve) => { finish = resolve })
    })
    const input = pickerInput([imageFile('shot.png')])

    const pending = composer.handleFileSelect({ target: input } as unknown as Event)
    expect(composer.uploads.value).toEqual([{ id: expect.any(Number), image: input.files![0], label: 'Image 1', loaded: 50, total: 100 }])

    finish(uploaded())
    await pending
    expect(composer.uploads.value).toEqual([])
  })

  it('orders concurrent batches by selection and compacts after removal and partial refusal', async () => {
    const { composer, store } = makeComposer()
    const el = attachTextarea(composer)
    // Mirror v-model so the browser caret follows each prompt insertion.
    const stop = watch(composer.draft, text => { el.value = text })
    store.pendingImagesFor(CHAT_ID).push('old')
    let finish!: (result: ImageUploadResult) => void
    store.uploadImagesUnstaged
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(uploaded('last'))
    const first = composer.handleDrop(dropEvent([imageFile(), imageFile()]))
    const second = composer.handleDrop(dropEvent([imageFile()]))
    await nextTick()
    expect(store.uploadImagesUnstaged).toHaveBeenCalledTimes(2)
    expect(store.stageImageUpload).not.toHaveBeenCalled()
    expect(composer.uploads.value.map(u => u.label)).toEqual(['Image 2', 'Image 3', 'Image 4'])
    const keys = composer.uploads.value.map(u => u.id)
    composer.removePendingImage(0)
    expect(composer.uploads.value.map(u => u.id)).toEqual(keys)
    expect(composer.uploads.value.map(u => u.label)).toEqual(['Image 1', 'Image 2', 'Image 3'])
    finish({ ...uploaded('kept'), imageSourceIndices: [1] })
    await Promise.all([first, second])
    expect(store.pendingImagesFor(CHAT_ID)).toEqual(['kept', 'last'])
    expect(composer.imageChips.value.map(chip => chip.key)).toEqual(keys.slice(1))
    expect(composer.draft.value).toBe('[Image 1] [Image 2] ')
    expect(composer.uploads.value).toEqual([])
    stop()
    el.parentElement?.remove()
  })

  it.each([
    { unmount: true, lastFails: false },
    { unmount: true, lastFails: true },
    { unmount: false, lastFails: false },
    { unmount: false, lastFails: true },
  ])('guards a compacted draft until the final upload settles ($unmount, $lastFails)', async ({ unmount, lastFails }) => {
    const scope = effectScope()
    const { composer, store } = scope.run(() => makeComposer())!
    attachTextarea(composer)
    let failFirst!: () => void
    let finishLast!: () => void
    store.uploadImagesUnstaged
      .mockImplementationOnce(() => new Promise((_, reject) => { failFirst = () => reject(new Error('first failed')) }))
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        finishLast = () => lastFails ? reject(new Error('last failed')) : resolve(uploaded('last'))
      }))
    const first = composer.handleDrop(dropEvent([imageFile()]))
    const last = composer.handleDrop(dropEvent([imageFile()]))
    if (unmount) scope.stop()
    failFirst()
    await first
    // A reload sees storage without this page's live queue.
    expect.soft(readChatDraft(CHAT_ID)).toBe('[Image 1] ')
    expect.soft(needsImageReview(CHAT_ID)).toBe(true)
    expect.soft(needsImageReview(CHAT_ID, undefined, true)).toBe(false)
    finishLast()
    await last
    expect(needsImageReview(CHAT_ID)).toBe(false)
    expect(readChatDraft(CHAT_ID)).toBe(lastFails ? '' : '[Image 1] ')
    expect(store.pendingImagesFor(CHAT_ID)).toEqual(lastFails ? [] : ['last'])
    scope.stop()
  })

  it('keeps an independent review after the unmounted queue drains', async () => {
    const scope = effectScope()
    const { composer, store } = scope.run(() => makeComposer())!
    attachTextarea(composer)
    store.uploadImagesUnstaged.mockResolvedValueOnce(uploaded()).mockResolvedValueOnce(uploaded('last'))
    const first = composer.handleDrop(dropEvent([imageFile()]))
    const last = composer.handleDrop(dropEvent([imageFile()]))
    composer.draft.value = 'Literal [Image 2]'
    scope.stop()
    await Promise.all([first, last])
    expect(readChatDraft(CHAT_ID)).toBe('Literal [Image 2]')
    expect(needsImageReview(CHAT_ID, undefined, true)).toBe(true)
  })

  it('keeps progress and prompt numbering when the draft is reopened mid-upload', async () => {
    const scope = effectScope()
    const { composer, store } = scope.run(() => makeComposer())!
    const editor = attachTextarea(composer)
    let finish!: (result: ImageUploadResult) => void
    store.uploadImagesUnstaged.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = composer.handleDrop(dropEvent([imageFile()]))
    expect(needsImageReview(CHAT_ID)).toBe(true)
    scope.stop()
    editor.parentElement?.remove()
    const next = effectScope()
    const reopened = next.run(() => makeComposer({ store }).composer)!
    expect(reopened.draft.value).toBe('[Image 1] ')
    expect(reopened.reviewImages.value).toBe(false)
    reopened.draft.value = 'See [Image 1] again'
    const field = attachTextarea(reopened, reopened.draft.value)
    field.setSelectionRange(0, 3)
    expect(reopened.uploads.value.map(u => u.label)).toEqual(['Image 1'])
    finish(uploaded('new'))
    await pending
    expect(reopened.uploads.value).toEqual([])
    expect(needsImageReview(CHAT_ID)).toBe(false)
    expect(reopened.draft.value).toBe('See [Image 1] again')
    expect(readChatDraft(CHAT_ID)).toBe(reopened.draft.value)
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 3])
    next.stop()
  })

  it('reports a failed image upload and clears the bar', async () => {
    const { composer, store } = makeComposer()
    store.uploadImagesUnstaged.mockRejectedValueOnce(new Error('boom'))

    await composer.handleFileSelect({ target: pickerInput([imageFile()]) } as unknown as Event)

    expect(store.pushErrorToast).toHaveBeenCalledWith('Could not attach images', 'boom')
    expect(composer.uploads.value).toEqual([])
  })

  it('a picked document stages as a file chip and a picked image as a thumbnail', async () => {
    const ref = `drop_${'d'.repeat(32)}`
    const postForm = fakePostForm({ file_refs: [{ ref, name: 'a.md' }] })
    const { composer, store } = makeComposer({ postForm })
    const image = imageFile()

    await composer.handleFileSelect({ target: pickerInput([textFile('a.md'), image]) } as unknown as Event)

    expect(postForm).toHaveBeenCalledTimes(1)
    expect(store.addPendingFiles).toHaveBeenCalledWith(CHAT_ID, [{ ref, name: 'a.md' }])
    expect(store.uploadImagesUnstaged).toHaveBeenCalledTimes(1)
    expect(store.uploadImagesUnstaged).toHaveBeenCalledWith(CHAT_ID, [image], expect.any(Function))
  })

  it('labels a multi-file upload by count', async () => {
    const { composer } = makeComposer({
      postForm: vi.fn<FormPoster>((_url, _form, onProgress) => {
        onProgress?.(1, 2)
        return new Promise(() => {})
      }),
    })

    void composer.handleFileSelect({ target: pickerInput([textFile('a.md'), textFile('b.md')]) } as unknown as Event)

    expect(composer.uploads.value[0].label).toBe('2 files')
  })
})
