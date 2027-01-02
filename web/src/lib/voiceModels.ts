import { t } from '../i18n'
import { voiceModelHandler } from './voiceModelBridge'
export { dictationHandler, hasVoiceModels } from './voiceModelBridge'

export const includedModel = 'phonon-31m-en'

export function hasAndroidPhonon() {
  const native = (globalThis as { ciaobotNative?: { platform?: string; phonon?: boolean } }).ciaobotNative
  return native?.platform === 'android' && native.phonon === true
}

export type DictationOp = 'status' | 'download' | 'cancel' | 'remove' | 'apple' | 'android' | 'fluid'
  | 'nano' | 'download-nano' | 'cancel-nano' | 'remove-nano'
export interface DictationModelStatus {
  available?: boolean
  canRemove?: boolean
  canCancel?: boolean
  state: 'checking' | 'absent' | 'downloading' | 'installed' | 'error' | 'removing'
  progress: number
}
/** The top level describes Fluid Speech Pro; `nano` describes Cohere Nano where the app offers it. */
export interface DictationStatus extends DictationModelStatus {
  engine?: 'apple' | 'android' | 'fluid' | 'nano'
  macSource?: boolean
  /** The iPhone is still asking its Mac; read the status again for `available`. */
  inventoryPending?: boolean
  nano?: DictationModelStatus
}
export interface DictationHandler {
  postMessage(message: { op: DictationOp }): Promise<DictationStatus>
}

export interface VoiceModel {
  id: string
  languages: string[]
  bytes: number
  installed: boolean
  voices?: string[]
  selectedVoice?: string
  available?: boolean
}

export interface VoiceLibrary {
  supportsVoicePicker?: boolean
  macSource?: boolean
  models: VoiceModel[]
  selectedModel?: string
  hasGlobalChoice?: boolean
  cli?: 'missing' | 'login' | 'ready'
  cliLocation?: 'standalone' | 'local' | 'hf' | 'brew' | 'intel'
}

export type VoiceRequest =
  | { action: 'list' | 'terminal' | 'stop' | 'cancel' }
  | { action: 'choose'; model: string; voice?: string }
  | { action: 'download' | 'remove'; model: string }
  | { action: 'preview'; model: string; language: string }

/** Says which Mac lacks the model: the phone copies only from the one it is connected to. */
export function modelMissingOnMac(mac: string): string {
  return mac
    ? t('{mac} doesn’t have this model yet. Download it in Ciaobot on that Mac, then recheck.').replace('{mac}', () => mac)
    : t(errors.source)
}

/** Lets the iOS app report a running download here instead of covering the page with its own
 *  sheet. Returning true claims the progress display; older apps never call it. */
export function onVoiceDownload(show: (fraction: number) => boolean): () => void {
  const page = globalThis as { ciaobotVoiceDownload?: (fraction: number) => boolean }
  page.ciaobotVoiceDownload = show
  return () => { if (page.ciaobotVoiceDownload === show) delete page.ciaobotVoiceDownload }
}

const errors = {
  source: 'The connected Mac doesn’t have this model yet. Download it in Ciaobot on that Mac, then recheck.',
  access: 'Model access denied. Accept the terms on Hugging Face with the same account you used in Terminal, then retry.',
  download: 'Download failed. Check your connection and free space, then retry.',
  verify: 'The download failed verification. Download it again.',
  busy: 'Another voice operation is in progress. Recheck when it finishes.',
  invalid: 'This choice is unavailable. Recheck the library.',
  login: 'Sign in to Hugging Face in Terminal, then recheck.',
  missing: 'Install the Hugging Face CLI, then recheck.',
  remove: 'Could not remove this model. Recheck and try again.',
  preview: 'Could not play this preview. Check your audio output and try again.',
  terminal: 'Could not open Terminal. Open it from Applications → Utilities.',
}

type Reply = (VoiceLibrary | { models?: never }) & { error?: keyof typeof errors | 'cancelled' }
export interface VoiceModelHandler { postMessage(request: VoiceRequest): Promise<Reply> }

export async function voiceRequest(request: VoiceRequest) {
  const unavailable = 'Could not reach the voice library on this Mac. Recheck and try again.'
  try {
    const reply = await voiceModelHandler()?.postMessage(request)
    if (reply?.error === 'cancelled') return { library: reply.models ? reply : undefined, error: '', cancelled: true }
    if (reply && (reply.models || reply.error || ['terminal', 'preview', 'stop'].includes(request.action))) {
      return { library: reply.models ? reply : undefined, error: reply.error ? errors[reply.error] ?? unavailable : '' }
    }
  } catch {
    // Native exceptions can include private command output.
  }
  return { library: undefined, error: unavailable }
}
