export const includedModel = 'phonon-31m-en'

export type DictationOp = 'status' | 'download' | 'cancel' | 'remove'
export interface DictationStatus {
  canRemove?: boolean
  state: 'checking' | 'absent' | 'downloading' | 'installed' | 'error' | 'removing'
  progress: number
}
export interface DictationHandler {
  postMessage(message: { op: DictationOp }): Promise<DictationStatus>
}

export function dictationHandler() {
  const bridge = (globalThis as { webkit?: { messageHandlers?: { ciaobotDictationModel?: DictationHandler } } })
    .webkit?.messageHandlers?.ciaobotDictationModel
  return typeof bridge?.postMessage === 'function' ? bridge : undefined
}

export interface VoiceModel {
  id: string
  languages: string[]
  bytes: number
  installed: boolean
}

export interface VoiceLibrary {
  models: VoiceModel[]
  selectedModel?: string
  hasGlobalChoice?: boolean
  cli: 'missing' | 'login' | 'ready'
  cliLocation?: 'standalone' | 'local' | 'hf' | 'brew' | 'intel'
}

export type VoiceRequest =
  | { action: 'list' | 'terminal' | 'stop' }
  | { action: 'choose' | 'download' | 'remove'; model: string }
  | { action: 'preview'; model: string; language: string }

const errors = {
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

type Reply = (VoiceLibrary | { models?: never }) & { error?: keyof typeof errors }
interface Handler { postMessage(request: VoiceRequest): Promise<Reply> }

function handler() {
  return (globalThis as { webkit?: { messageHandlers?: { ciaobotVoiceModels?: Handler } } })
    .webkit?.messageHandlers?.ciaobotVoiceModels
}

export function hasVoiceModels() {
  return typeof handler()?.postMessage === 'function'
}

export async function voiceRequest(request: VoiceRequest) {
  const unavailable = 'Could not reach the voice library on this Mac. Recheck and try again.'
  try {
    const reply = await handler()?.postMessage(request)
    if (reply && (reply.models || reply.error || ['terminal', 'preview', 'stop'].includes(request.action))) {
      return { library: reply.models ? reply : undefined, error: reply.error ? errors[reply.error] ?? unavailable : '' }
    }
  } catch {
    // Native exceptions can include private command output.
  }
  return { library: undefined, error: unavailable }
}
