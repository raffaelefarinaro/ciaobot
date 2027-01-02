import { shallowRef, type InjectionKey } from 'vue'

// The native player and microphone are shared by the panes of one document.
export const voiceSource = shallowRef<{
  chatId: string
  stop(): void
  editDetached(change: (text: string) => string): void
  readonly player?: { paused: boolean; toggle(): void; show(): void; title?: string }
}>()
export const showVoiceSource: InjectionKey<(chatId: string) => void> = Symbol('showVoiceSource')
