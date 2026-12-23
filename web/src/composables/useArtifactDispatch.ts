import { onScopeDispose, ref, watch } from 'vue'
import { MAX_ARTIFACT_REQUEST } from '../lib/artifactActions'
import { useProjectStore } from '../stores/projects'

const SEND_TIMEOUT_MS = 15_000
const DOUBLE_CLICK_MS = 500

/** One preview owns one progress channel. Mount a fresh scope for a replacement frame. */
export function useArtifactDispatch(chatId: () => string | undefined, progress: (status: string) => void,
  documentFrame?: () => HTMLIFrameElement | undefined) {
  const pending = ref(false)
  const destination = ref<string>()
  const status = ref('')
  let generation = 0
  let release: (() => void) | undefined
  // An unconfirmed write may already have run. Leave recovery to the chat's
  // retained frame and receipt reconciliation, never issue it a second ID.
  const uncertain = new Set<string>()
  let lastAccepted: { key: string; at: number } | undefined

  function reset() {
    generation++
    release?.()
    release = undefined
    pending.value = false
    destination.value = undefined
    status.value = ''
  }
  watch(() => {
    const id = chatId()
    if (!id) return
    const store = useProjectStore()
    const chat = store.chatById(id)
    const project = store.projectFor(id)
    if (store.activeChatId === id && chat && !chat.archived && chat.local !== false
      && project?.workspace === store.activeWorkspace) return JSON.stringify([id, project.project_id, project.workspace])
  }, reset, { flush: 'sync' })
  if (documentFrame) watch(documentFrame, reset, { flush: 'sync' })
  onScopeDispose(reset)

  async function dispatch(text: string, target: 'current' | 'new'): Promise<boolean> {
    if (pending.value) return false
    const source = chatId() ?? ''
    const body = text.trim()
    if (!source || !body || body.length > MAX_ARTIFACT_REQUEST) return false
    const store = useProjectStore()
    const project = store.projectFor(source)
    const key = JSON.stringify([source, target, body])
    if (!project || project.workspace !== store.activeWorkspace || store.activeChatId !== source
      || uncertain.has(key) || (lastAccepted?.key === key && Date.now() - lastAccepted.at < DOUBLE_CLICK_MS)) return false
    const projectId = project.project_id
    const eligible = (id: string) => {
      const chat = store.chatById(id)
      return chat?.project_id === projectId && !chat.archived && chat.local !== false
        && !store.pendingChatModeWrites[id] && store.projectFor(id)?.workspace === store.activeWorkspace
    }
    if (!eligible(source)) return false
    reset()
    const ticket = generation
    pending.value = true
    function report(next: string) {
      if (ticket !== generation || status.value === next) return
      status.value = next
      progress(next)
    }
    try {
      const sendId = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
        byte => byte.toString(16).padStart(2, '0')).join('')
      // deferOpen isolates creation from concurrent opens and leaves the
      // selected chat, draft storage and both mounted composers alone.
      const id = target === 'current' ? source : (await store.createChat(
        projectId, undefined, undefined, undefined, { deferOpen: true },
      )).chat_id
      if (ticket !== generation) return false
      if (!id || (target === 'new' && id === source) || !eligible(source) || !eligible(id)) {
        report('error')
        return false
      }
      destination.value = id
      return await new Promise<boolean>(resolve => {
        let sent = false
        let confirmed = false
        let closed = false
        const queueId = ref<string>()
        const timeout = setTimeout(() => finish(sent ? 'unconfirmed' : 'error'), SEND_TIMEOUT_MS)
        const stop = store.observeChatEvents(id, (event, activeRun) => {
          if (closed || !sent || generation !== ticket) return
          const chat = store.chatById(id)
          if (!chat || chat.archived || chat.local === false || chat.project_id !== projectId) return reset()
          if (event.type === 'RUN_ERROR') {
            if ((event.ciao?.send_id ?? activeRun) === sendId) finish('error', true)
          } else if (event.type === 'RUN_STARTED' && event.threadId === id && event.runId === sendId) {
            started()
          } else if (event.type === 'RUN_FINISHED' && event.threadId === id && event.runId === sendId) {
            if (event.outcome?.type === 'cancelled' || event.result?.is_error || event.result?.stopped) finish('error', true)
            else if (store.activeQuestions[id]?.length || store.pendingPermissions[id]?.length) finish('waiting', true)
            else if (event.outcome?.type === 'success' || event.result) finish('completed', true)
          } else if (event.type === 'CUSTOM' && event.name === 'ciao.server_restarting' && event.value.send_id === sendId) {
            finish('error', true)
          } else if (event.type === 'CUSTOM' && event.name === 'ciao.queued' && event.value.send_id === sendId) {
            accept()
            queueId.value = event.value.id || sendId
            report(event.value.waiting ? 'waiting' : 'queued')
          } else if (event.type === 'CUSTOM' && event.name === 'ciao.user_echo' && event.value.send_id === sendId) {
            if (event.value.duplicate) accept()
            else started()
          } else if (activeRun === sendId && confirmed) {
            report(store.activeQuestions[id]?.length || store.pendingPermissions[id]?.length
              || store.activeCapabilityQuestions[id]?.length ? 'waiting' : 'working')
          }
        })
        function started() {
          queueId.value = undefined
          accept()
          report('working')
        }
        function accept() {
          if (confirmed) return
          confirmed = true
          lastAccepted = { key, at: Date.now() }
          uncertain.delete(key)
          clearTimeout(timeout)
          resolve(true)
          report('accepted')
        }
        function finish(next: string, known = false) {
          if (known) uncertain.delete(key)
          if (next !== 'error' && next !== 'unconfirmed') accept()
          release?.()
          report(next)
        }
        function send() {
          if (sent || closed || !store.chatSocketReady(id)) return
          if (!eligible(source) || !eligible(id)) return finish('error')
          // Never enter sendMessage's text-based offline coalescing path.
          // The store owns queue choice and recovery once this write starts.
          sent = true
          uncertain.add(key)
          try {
            if (!store.sendMessage(id, body, { composed: body, sendId, fileComments: [], chatComments: [] })) {
              finish('error', true)
            }
          } catch {
            finish('error')
          }
        }
        // Follow only an acknowledged entry, never an optimistic chip. A
        // removal can race a drain, so keep listening for the matching run.
        const stopQueue = watch(() => {
          const entryId = queueId.value
          if (!entryId) return
          const entry = store.queuedMessages[id]?.find(item => item.id === entryId)
          return !entry ? 'unconfirmed' : entry.waiting ? 'waiting' : 'queued'
        }, next => {
          if (next) report(next)
        })
        const unwatch = watch(() => store.chatSocketReady(id), ready => {
          if (ready) send()
          // Only viewed chats get the store's automatic reconnect and replay.
          else if (confirmed && target === 'new' && !store.isViewedChat(id)) finish('unconfirmed')
        })
        release = () => {
          if (closed) return
          closed = true
          clearTimeout(timeout)
          unwatch()
          stopQueue()
          stop()
          resolve(false)
          if (target === 'new' && !store.isViewedChat(id)) store.disconnectWs(id)
        }
        store.connectWs(id)
        send()
      })
    } catch {
      if (ticket === generation) {
        release?.()
        report('error')
      }
      return false
    } finally {
      if (ticket === generation) pending.value = false
    }
  }
  return { dispatch, pending, destination, status }
}
