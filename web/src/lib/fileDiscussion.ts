/** Open a chat about one vault file, with that file pinned beside it.
 *
 * Three surfaces start the same conversation — the file viewer's "Discuss in
 * chat", the sidebar's workspace-guide card, and the retirement queue's "Talk
 * about it" — and each had its own copy of the same four steps: find the
 * workspace's General project, seed a draft, create the chat, pin the file.
 * The copies had already drifted (only one of them said which workspace was
 * missing a General project), so they live here instead.
 *
 * Except for keyed Workspace care actions, the prompt is a draft: these entry points exist so the
 * user can ask their own question about a file before deciding anything, and
 * an auto-sent message spends the first turn on a question they did not ask.
 * The proposal queue's "talk about it" is deliberately the other shape — it
 * runs in the background and reports back.
 */
import { t } from '../i18n'
import { api } from './api'
import { readChatDraft, writeChatDraft } from './chatDrafts'
import { formatFileComments } from './commentContext'
import { isPinnableFilePath } from './pinnableFile'
import type { useProjectStore } from '../stores/projects'
import type { ChatInfo } from './types'

type ProjectStore = ReturnType<typeof useProjectStore>

export interface FileDiscussionOptions {
  /**
   * The file to talk about and pin, as the file viewer opens it (relative to
   * the install's workspace root, or absolute). It is resolved to its absolute
   * identity before pinning: a pin anchors a relative path at the chat's agent
   * root, which is a different folder from the viewer's.
   */
  path: string
  /** Opening message, normally pre-filled into the composer for the user to edit. */
  seed: string
  /** Only the creator of this Workspace care discussion sends the first turn. */
  careKey?: string
  /** Chat title. Defaults to `Discuss <filename>`. */
  title?: string
  /**
   * Workspace the chat belongs in. Defaults to the active one; naming it
   * matters for a row that carries its own workspace, because a note from
   * work discussed in a personal chat is read against the wrong vault.
   */
  workspace?: string
  /** Cancel navigation if the initiating context changed during an async step. */
  stillCurrent?: () => boolean
  /** Active Unsure finding for which the engine creates or reuses a discussion. */
  unsureItemId?: string
  unsureSection?: string
  unsureToken?: string
  /** Leave opening to the caller after the draft and pin are ready. */
  deferOpen?: boolean
}

/** The prepared chat, or null when it could not be prepared (a toast says why). */
export async function startFileDiscussion(
  store: ProjectStore,
  { path, seed, title, workspace, stillCurrent, deferOpen, unsureItemId, unsureSection, unsureToken, careKey }: FileDiscussionOptions,
): Promise<ChatInfo | null> {
  if (!path) return null
  if (stillCurrent && !stillCurrent()) return null
  const target = workspace || store.activeWorkspace
  // Resolved through the store's own lookup rather than a fourth copy of the
  // `is_auto && name === 'General'` predicate, and resolved BEFORE the switch:
  // a workspace with no General project must not drag the app out of the one
  // the user is actually in.
  const general = store.generalProject(target)
  if (!general) {
    store.pushErrorToast(t('Cannot start chat'), t('No General project found in the {workspace} workspace.').replace('{workspace}', () => target))
    return null
  }
  // Resolved before the switch, with the viewer's own resolver, so a file that
  // cannot be found costs no workspace switch and no orphan chat. A file the
  // pin cannot hold (a PDF or Office document the viewer converts) is not
  // resolved and not pinned: the chat still opens, as it always did.
  let identity = ''
  if (!unsureItemId && isPinnableFilePath(path)) {
    try {
      identity = (await api.get<{ path: string }>(`/api/workspace-file-path?path=${encodeURIComponent(path)}`)).path
    } catch (e) {
      if (stillCurrent && !stillCurrent()) return null
      store.pushErrorToast(t('Could not start discussion'), e instanceof Error ? e.message : String(e))
      return null
    }
  }
  if (stillCurrent && !stillCurrent()) return null
  // Read after the await: the user may have switched workspace or chat meanwhile.
  const previous = store.activeWorkspace
  const previousChatId = store.activeChatId
  if (target !== previous) {
    try {
      // A declined settings guard is the user's own Cancel: no chat, no toast.
      if ((await store.switchWorkspace(target)) === false) return null
      if (stillCurrent && !stillCurrent()) return null
    } catch (e) {
      // Inside the guard, not above it: the contract is "the chat, or null and
      // a toast", and `switchWorkspace` can reject on its own (it awaits a
      // dynamic `../router` import and a `router.push`). None of the three
      // callers guards this call — the viewer and the sidebar `await` it bare
      // and the queue row only has a `try/finally` — so an escaping rejection
      // ends the click in an unhandled rejection with nothing on screen.
      store.pushErrorToast(
        t('Could not start discussion'),
        e instanceof Error ? e.message : String(e),
      )
      return null
    }
  }
  try {
    const chatTitle = title || `Discuss ${path.split('/').pop() || path}`
    if (careKey) {
      // A duplicate POST is refused by the engine. Never send a draft, viewer
      // comments or attachments as part of this one-click request.
      const chat = await store.createChat(general.project_id, chatTitle, undefined, undefined, {
        careKey, manualApproval: true, deferOpen: true, shouldOpen: stillCurrent,
      })
      const id = chat.chat_id
      let accepted = false
      try {
        if (identity && !await store.pinFile(id, identity)) return null
        await store.switchChat(id, { skipHistory: true, shouldOpen: stillCurrent, awaitNavigation: true })
        if (store.activeChatId !== id || store.activeWorkspace !== target) return null
        accepted = store.sendMessage(id, seed, { composed: seed, fileComments: [], chatComments: [] })
        return accepted ? chat : null
      } finally {
        // The link already exists. Leave a manual recovery draft only when
        // the send was never accepted, including by the deferred send queue.
        if (!accepted && !readChatDraft(id) && !store.messages[id]?.some(m => m.role === 'user')) {
          writeChatDraft(id, seed, undefined, { projectId: general.project_id, workspace: target })
          if (readChatDraft(id) !== seed) store.pushErrorToast(t('Question not sent'), t('Could not save the question on this device.'))
        }
      }
    }
    const pending = store.fileComments[path] ?? []
    const draft = pending.length ? `${seed}\n\n${formatFileComments(pending)}` : seed
    if (unsureItemId) {
      const chat = await store.createChat(general.project_id, chatTitle, draft, undefined, {
        unsureItemId, unsureSection, unsureToken, deferOpen: true, shouldOpen: stillCurrent,
      })
      if (stillCurrent && !stillCurrent()) return null
      await store.switchChat(chat.chat_id, { shouldOpen: stillCurrent })
      return chat
    }
    const chat = stillCurrent || deferOpen
      ? await store.createChat(general.project_id, chatTitle, draft, undefined, { shouldOpen: stillCurrent, deferOpen })
      : await store.createChat(general.project_id, chatTitle, draft)
    if (stillCurrent && !stillCurrent()) return null
    // Pin it so the chat opens split-view with the file itself visible.
    if (identity && (!stillCurrent || stillCurrent())) await store.pinFile(chat.chat_id, identity)
    return chat
  } catch (e) {
    if (stillCurrent && !stillCurrent()) return null
    // The switch is committed before the POST, so a rejected creation would
    // otherwise leave the app scoped to a workspace the user never asked for,
    // with nothing to show for the click but a toast. Putting the workspace
    // back is not enough: `switchWorkspace` disconnected the previous chat's
    // socket and cleared it, so the user would land on the home screen having
    // lost the conversation they were in. `switchChat` restores that chat —
    // and its workspace with it, through `ensureWorkspaceForChat`.
    if (target !== previous) {
      // Mirror `chatExistsInList`: an archived previous chat must not be
      // switched back to — fall through to the workspace fallback instead.
      if (previousChatId && store.chats.some(c => c.chat_id === previousChatId && !c.archived)) {
        await store.switchChat(previousChatId)
      } else {
        await store.switchWorkspace(previous)
      }
    }
    store.pushErrorToast(t('Could not start discussion'), e instanceof Error ? e.message : String(e))
    return null
  }
}
