import { watch } from 'vue'

// A new chat can render before its socket assigns a send_id. Match the
// exact optimistic message once, even if another pane shows the same text.
export type Lift = NonNullable<ReturnType<typeof captureSendLift>>
const homeLifts = new WeakMap<object, { lift: Lift; dispose: () => void }>()

export function rememberHomeLift(message: object, lift: Lift, selected: () => boolean) {
  // A workspace guard can prevent selection. Once selected, let the lazy
  // panel finish loading; ChatLayout handles router refusals separately.
  const timer = setTimeout(() => { if (!selected()) dispose() }, 1000)
  const stop = watch(selected, active => { if (!active) dispose() }, { flush: 'sync' })
  function dispose() {
    clearTimeout(timer)
    stop()
    homeLifts.delete(message)
  }
  homeLifts.set(message, { lift, dispose })
}

export function takeHomeLift(message: object) {
  const pending = homeLifts.get(message)
  pending?.dispose()
  return pending?.lift
}

// Only capture geometry here. Playback belongs to the lazy chat panel.
export function captureSendLift(source: HTMLElement) {
  if (!source.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  const origin = source.closest<HTMLElement>('.chat-panel,.home-intake')
  const queued = !(source instanceof HTMLTextAreaElement)
  const input = queued ? source.querySelector<HTMLElement>('.queued-text') ?? source : source
  if (!origin || !input.offsetWidth || input.scrollTop || input.scrollHeight > input.clientHeight + 1) return
  if (queued) {
    const list = source.closest('.queued-list')?.getBoundingClientRect()
    const row = source.getBoundingClientRect()
    if (!list || row.top < list.top - 1 || row.bottom > list.bottom + 1
      || source.querySelector('.comment-chip:not(.file-chip,.image-preview)')) return
  }
  const field = input.getBoundingClientRect()
  const style = getComputedStyle(input)
  const x = field.left + parseFloat(style.paddingLeft)
  const y = field.top + parseFloat(style.paddingTop)
  const draft = !queued ? source.value : input === source ? '' : input.textContent || ''
  const width = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  const font = style.font
  const whiteSpace = style.whiteSpace
  const fontSize = parseFloat(style.fontSize)
  const tray = queued ? source : origin.querySelector('.pending-attachments')
  const chips = tray ? Array.from(tray.querySelectorAll('.image-preview,.file-chip'), el => el.getBoundingClientRect()) : []
  if (tray) {
    const clip = tray.getBoundingClientRect()
    if (chips.some(c => c.top < clip.top || c.bottom > clip.bottom || c.left < clip.left || c.right > clip.right)) return
  }

  return { x, y, draft, width, font, whiteSpace, fontSize, chips }
}
