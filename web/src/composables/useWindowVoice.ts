import { effectScope, onBeforeUnmount, shallowRef, watch } from 'vue'
import { isIosClient } from '../lib/pwaPlatform'
import { voiceSource } from '../lib/voiceSource'
import { createVoice, supportsIosPlayer, type VoiceState } from './useChatVoice'

type Pane = { state: VoiceState; send: Parameters<typeof createVoice>[2]; draft: Parameters<typeof createVoice>[3] }
type Source = { show(): void; persist(text: string): void; title?: string }

let detached: ReturnType<typeof windowVoice> | undefined

// Keep only the native request and its watchers across keyed ChatPanel mounts.
// Drop the old pane's send and editor callbacks as soon as it goes away.
function windowVoice(key: string, source: Source) {
  const ios = supportsIosPlayer()
  const scope = effectScope(true)
  const pane = shallowRef<Pane>()
  const away: VoiceState = { active: false, loading: false, streaming: false, hasDraft: false, blocked: false }
  const state = new Proxy(away, {
    get: (_, field: keyof VoiceState) => (pane.value?.state ?? away)[field],
  })
  const voice = scope.run(() => createVoice(key, state, text => pane.value?.send(text) ?? false,
    (text, action, hints) => {
      if (pane.value) pane.value.draft(text, action, hints)
      else source.persist(text)
    }, undefined, source.show))!
  const owner = {
    chatId: key,
    get player() {
      if (ios && voice.playing && !state.active) {
        return { paused: voice.readingPaused, toggle: voice.toggleReading, show: source.show, title: source.title }
      }
    },
    stop: () => voice.inline ? voice.saveDictation() : voice.interrupt(),
    editDetached(change: (text: string) => string) {
      if (!pane.value && voice.inline) voice.updateTranscript(change(voice.caption))
    },
  }
  function warn(event: BeforeUnloadEvent) {
    event.preventDefault()
    event.returnValue = true
  }
  const controller = {
    key,
    attach(binding: Pane) {
      if (detached === controller) {
        detached = undefined
        window.removeEventListener('beforeunload', warn)
      }
      pane.value = binding
      onBeforeUnmount(() => {
        if (pane.value !== binding) return
        if (voiceSource.value !== owner) { scope.stop(); return }
        detached = controller
        pane.value = undefined
        if (voice.inline) window.addEventListener('beforeunload', warn)
        voice.setComposing(false)
      })
      return voice
    },
  }
  scope.run(() => {
    watch(() => (!ios && voice.inline) || (!voice.open && !!voice.playing), active => {
      if (active) voiceSource.value = owner
      else if (voiceSource.value === owner) {
        voiceSource.value = undefined
        if (detached === controller) {
          detached = undefined
          window.removeEventListener('beforeunload', warn)
          // Let the native final finish writing its draft before cleanup.
          queueMicrotask(() => scope.stop())
        }
      }
    }, { flush: 'sync' })
  })
  return controller
}

export function useWindowVoice(
  key: string, state: VoiceState, send: Pane['send'], draft: Pane['draft'],
  // A composer without a chat (Home) starts voice mode its own way.
  startConversation?: () => void,
  source?: Source,
) {
  const mac = window as Window & { ciaoVoiceSourceFocus?: boolean; ciaoBackgroundVoice?: boolean }
  if (source && (supportsIosPlayer() || (mac.ciaoVoiceSourceFocus === true && mac.ciaoBackgroundVoice === true && !isIosClient()))) {
    const controller = detached?.key === key ? detached : windowVoice(key, source)
    return controller.attach({ state, send, draft })
  }
  return createVoice(key, state, send, draft, startConversation)
}
