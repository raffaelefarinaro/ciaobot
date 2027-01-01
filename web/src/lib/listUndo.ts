import { t } from '../i18n'
import { useProjectStore } from '../stores/projects'
import { withKeepalive } from './api'
import { apiErrorMessage } from './errorMessage'

export const UNDO_WINDOW_MS = 5_000

type Action = () => void | Promise<unknown>
interface ListUndo {
  key: string
  title: string
  body: string
  undo: Action
  /** The deferred write. It can run while the page closes, so it must start its
   *  request before its first await. */
  commit?: Action
}

// The store owns the clock, so changing panes or unmounting a row never
// dismisses a toast. A second toggle supersedes only its own previous offer.
export function offerUndo({ key, title, body, undo, commit }: ListUndo) {
  const store = useProjectStore()
  const workspace = store.activeWorkspace
  const previous = store.toasts.find(item => item.undo?.workspace === workspace && item.undo.key === key)
  if (previous) store.dismissToast(previous.id)
  let settled = false
  async function settle(action?: Action) {
    if (settled) return
    settled = true
    try {
      await action?.()
    } catch (error) {
      store.pushErrorToast(t('Could not complete action'), apiErrorMessage(error))
    }
  }
  store.pushToast({
    chat_id: '', title, body, actionLabel: t('Undo'),
    onAction: () => { if (store.activeWorkspace === workspace) void settle(undo) },
    undo: {
      key, workspace, duration: UNDO_WINDOW_MS, deferred: !!commit,
      finish: () => { void settle(commit && (() => withKeepalive(commit))) },
    },
  })
}
