/**
 * Needs-you chat actions: pure helpers, no Vue imports.
 *
 * The engine owns the action and sends its kind, state and params. The PWA
 * composes all card copy here from kind and params; the engine sends no
 * display prose except `error` and `note`.
 */
import { t } from '../i18n'
import { isBridgeMode, PERMISSION_MODE_COPY } from './permissionModes'
import type { ChatAction, ChatActionKind, ChatActionState } from './types'
import { cloneMailDraft, isMailDraft } from './mailDraftHandoff'

export const CHAT_ACTION_KINDS: readonly ChatActionKind[] = [
  'command', 'permission_mode', 'device_code', 'system_setting', 'restart', 'limit', 'request_input', 'provider_settings', 'mail_draft_handoff',
]

export const CHAT_ACTION_STATES: readonly ChatActionState[] = ['open', 'working', 'waiting', 'done', 'failed']

export interface ActionCopy {
  title: string
  why: string
  primaryLabel: string
  meta: string
}

export function isChatAction(value: unknown): value is ChatAction {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (typeof v.id !== 'string' || v.id.length === 0) return false
  if (!CHAT_ACTION_KINDS.includes(v.kind as ChatActionKind)) return false
  if (!CHAT_ACTION_STATES.includes(v.state as ChatActionState)) return false
  if (v.origin !== 'engine' && v.origin !== 'agent') return false
  if (typeof v.params !== 'object' || v.params === null || Array.isArray(v.params)) return false
  if (!Object.values(v.params as Record<string, unknown>).every(x => typeof x === 'string')) return false
  if (v.kind === 'provider_settings') {
    const p = v.params as Record<string, string>
    if (!['cli_mcp', 'claude_hosted_connectors'].includes(p.destination) ||
        !['claude', 'codex', 'opencode', 'agy'].includes(p.provider) || !p.workspace ||
        (p.destination === 'claude_hosted_connectors' && p.provider !== 'claude')) return false
  }
  if (v.kind === 'mail_draft_handoff' && (typeof v.revision !== 'string' || !v.revision || !isMailDraft(v.draft))) return false
  if (v.kind === 'request_input') {
    if (typeof v.revision !== 'string' || !v.revision || !v.input || typeof v.input !== 'object') return false
    const input = v.input as Record<string, unknown>
    if (typeof input.question !== 'string' || !Array.isArray(input.fields)) return false
    if (!input.fields.every((f: unknown) => {
      if (!f || typeof f !== 'object') return false
      const field = f as Record<string, unknown>
      if (typeof field.id !== 'string' || typeof field.label !== 'string' || typeof field.required !== 'boolean') return false
      if (field.kind === 'text') return true
      return (field.kind === 'single' || field.kind === 'multi') && Array.isArray(field.choices) &&
        field.choices.every((c: unknown) => !!c && typeof c === 'object' && typeof (c as Record<string, unknown>).id === 'string' && typeof (c as Record<string, unknown>).label === 'string')
    })) return false
  }
  return typeof v.error === 'string' && typeof v.created_at === 'number'
}

export function normalizeChatActions(value: unknown): ChatAction[] {
  return Array.isArray(value)
    ? value.filter(isChatAction).map(a => ({ ...a, params: { ...a.params }, ...(a.draft ? { draft: cloneMailDraft(a.draft) } : {}) }))
    : []
}

/** The display name of a device-code tool. The engine allows only gh and az. */
const DEVICE_TOOL_NAMES: Record<string, string> = { gh: 'GitHub CLI', az: 'Azure CLI' }

function deviceCodeCopy(action: ChatAction): ActionCopy {
  const tool = action.params.tool ?? ''
  const name = DEVICE_TOOL_NAMES[tool] ?? tool
  const meta = `${tool} · ${t('device code')}`
  switch (action.state) {
    case 'open':
      return {
        title: t('Sign in to {name}').replace('{name}', () => name),
        why: t('The agent needs {tool} signed in to continue.').replace('{tool}', () => tool),
        primaryLabel: 'Start sign-in',
        meta,
      }
    case 'working':
      return {
        title: t('Starting {name} sign-in…').replace('{name}', () => name),
        why: 'Starting a sign-in terminal for this chat.',
        primaryLabel: '',
        meta,
      }
    case 'waiting':
      return {
        title: t('Enter the code to sign in to {name}').replace('{name}', () => name),
        why: 'Enter this code on the page, then come back. The card updates by itself.',
        primaryLabel: '',
        meta,
      }
    case 'done':
      return { title: t('Signed in to {name}').replace('{name}', () => name), why: t('The agent can use {tool} now.').replace('{tool}', () => tool), primaryLabel: 'Continue the chat', meta }
    case 'failed':
      return {
        title: t('Couldn\'t sign in to {name}').replace('{name}', () => name),
        why: action.error || 'The sign-in did not finish.',
        primaryLabel: 'Try again',
        meta,
      }
  }
}

function commandCopy(action: ChatAction): ActionCopy {
  const meta = 'Suggested command'
  switch (action.state) {
    case 'working':
      return {
        title: 'Review it, then press Enter in the terminal',
        why: 'The command is typed at the prompt. Edit it if you want. Nothing has run.',
        primaryLabel: 'I ran it',
        meta,
      }
    case 'done':
      return {
        title: 'You ran the command',
        why: 'Continue lets the assistant check the result.',
        primaryLabel: 'Continue',
        meta,
      }
    default:
      return {
        title: 'Suggested command — review before running',
        why: action.params.note || "The assistant suggested this. Ciao has not checked it and won't run it for you.",
        primaryLabel: 'Type it in a terminal',
        meta,
      }
  }
}

/** Every restart card says what the restart costs, in the words Settings uses. */
const RESTART_COST = 'Restarting waits for running chats to finish, and closes any open question or approval cards.'

/** Where a restart card's button leads: the Settings control that restarts or updates. */
export function restartTarget(reason: string): string {
  return reason === 'update' ? '/settings#updates' : '/settings/advanced#restart-host'
}

function restartCopy(action: ChatAction): ActionCopy {
  const meta = 'Ciaobot · Settings'
  switch (action.params.reason) {
    case 'config':
      return {
        title: 'Restart Ciaobot to apply a setting',
        why: `${t('Ciao changed a setting that takes effect after Ciaobot restarts.')} ${t(RESTART_COST)}`,
        primaryLabel: 'Open Settings',
        meta,
      }
    case 'update':
      return {
        title: 'Update Ciaobot',
        why: `${t('An update is ready. Installing it restarts Ciaobot.')} ${t(RESTART_COST)}`,
        primaryLabel: 'Open Updates',
        meta,
      }
    default:
      return {
        title: 'Restart requested',
        why: `${t('Ciaobot needs a restart to apply a change.')} ${t(RESTART_COST)}`,
        primaryLabel: 'Open Settings',
        meta,
      }
  }
}

const PERMISSION_MODE_META = 'Permission mode'

function permissionModeCopy(action: ChatAction): ActionCopy {
  const mode = action.params.mode
  if (!isBridgeMode(mode)) {
    // A mode the PWA does not know is shown, never offered: no Start.
    return { title: 'Permission change requested', why: '', primaryLabel: '', meta: PERMISSION_MODE_META }
  }
  const name = t(PERMISSION_MODE_COPY[mode].name)
  const allows = t(PERMISSION_MODE_COPY[mode].allows)
  if (action.state === 'done') {
    return {
      title: t('Switched to {name}. It applies from the next turn.').replace('{name}', () => name),
      why: 'Continue starts that turn.',
      primaryLabel: 'Continue the chat',
      meta: PERMISSION_MODE_META,
    }
  }
  return {
    title: t('Switch this chat to {name}?').replace('{name}', () => name),
    why: action.state === 'failed' && action.error ? action.error : `${name}: ${allows}.`,
    primaryLabel: t('Switch to {name}').replace('{name}', () => name),
    meta: PERMISSION_MODE_META,
  }
}

/** The ten macOS privacy panes a `system_setting` card may open. The same titles as the engine. */
export const SYSTEM_SETTING_TITLES: Readonly<Record<string, string>> = {
  full_disk_access: 'Full Disk Access',
  calendars: 'Calendars',
  contacts: 'Contacts',
  reminders: 'Reminders',
  photos: 'Photos',
  screen_recording: 'Screen & System Audio Recording',
  accessibility: 'Accessibility',
  automation: 'Automation',
  camera: 'Camera',
  microphone: 'Microphone',
}

function systemSettingCopy(action: ChatAction): ActionCopy {
  const setting = action.params.setting ?? ''
  const english: string | undefined = SYSTEM_SETTING_TITLES[setting]
  const meta = `macOS · ${t('Privacy & Security')}`
  const fda = setting === 'full_disk_access'
  if (english === undefined) {
    return {
      title: 'Change a macOS privacy setting',
      why: action.params.note || 'Ciaobot needs a macOS privacy permission for what the agent is doing.',
      primaryLabel: action.state === 'done' ? 'Continue the chat' : '',
      meta,
    }
  }
  const title = t(english)
  if (action.state === 'done') {
    return {
      title: 'Turn it on in System Settings, then continue',
      why: fda
        ? 'Ciaobot picks up Full Disk Access after it restarts. Restart it from Settings, then continue.'
        : 'Continue tells the agent to try again.',
      primaryLabel: 'Continue the chat',
      meta,
    }
  }
  if (action.state === 'failed') {
    return {
      title: 'System Settings did not open',
      why: action.error || 'System Settings could not be opened.',
      primaryLabel: 'Try again',
      meta,
    }
  }
  const reason = action.params.note || t('Ciaobot needs {permission} permission on this Mac for what the agent is doing.').replace('{permission}', () => title)
  return {
    title: t('Allow {permission} in System Settings').replace('{permission}', () => title),
    why: fda
      ? `${reason} ${t('Turn on Ciaobot Server in the list. If it is not listed, add it with +. The change applies after Ciaobot restarts.')}`
      : reason,
    primaryLabel: 'Open System Settings',
    meta,
  }
}

/** The card copy for an action, or null for a kind with no copy yet. */
export function actionCopy(action: ChatAction): ActionCopy | null {
  switch (action.kind) {
    case 'mail_draft_handoff':
      return { title: 'Review your email draft', why: 'Edit and copy this draft into your mail client. Ciaobot will not send it.', primaryLabel: 'Continue chat', meta: 'Unsent draft' }
    case 'provider_settings':
      return { title: action.params.destination === 'claude_hosted_connectors' ? 'Open Claude.ai account settings' : 'Open provider MCP settings',
        why: 'Opening settings does not verify your connection. Return here and check it when ready.',
        primaryLabel: 'Check connection', meta: 'Provider settings' }
    case 'request_input':
      return { title: action.input?.question ?? 'Input requested', why: 'Your answer supplies information; it does not approve another action.', primaryLabel: '', meta: 'Question' }
    case 'command':
      return commandCopy(action)
    case 'restart':
      return restartCopy(action)
    case 'permission_mode':
      return permissionModeCopy(action)
    case 'system_setting':
      return systemSettingCopy(action)
    case 'device_code':
      return deviceCodeCopy(action)
    default:
      return null
  }
}

/** The engine's refusal reason from a rejected request, or '' when there is none. */
export function chatActionErrorReason(e: unknown): string {
  const err = (e ?? null) as { payload?: { error?: unknown } } | null
  return typeof err?.payload?.error === 'string' ? err.payload.error : ''
}

/** The URL when it is http or https, else null. Nothing else is ever opened or linked. */
export function safeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}
