import type { DictationHandler, VoiceModelHandler } from './voiceModels'

// The sidebar needs device capabilities, but only Settings needs the library
// requests and their error messages.
function handlers() {
  return (globalThis as { webkit?: { messageHandlers?: {
    ciaobotDictationModel?: DictationHandler
    ciaobotVoiceModels?: VoiceModelHandler
  } } }).webkit?.messageHandlers
}

export function dictationHandler() {
  const bridge = handlers()?.ciaobotDictationModel
  return typeof bridge?.postMessage === 'function' ? bridge : undefined
}

export function voiceModelHandler() {
  return handlers()?.ciaobotVoiceModels
}

export function hasVoiceModels() {
  return typeof voiceModelHandler()?.postMessage === 'function'
}
