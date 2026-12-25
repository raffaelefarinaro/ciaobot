import { watch } from 'vue'
import './recordingPill.css'

/** Draw the live microphone bars and elapsed minutes and seconds inside `el`,
 *  the pill dictation and voice mode share. Returns the cleanup. */
export function attachRecordingPill(el: HTMLElement, recording: { since: number; levels: number[] }) {
  el.classList.add('recording-pill')
  const bars = Array.from({ length: 5 }, () => el.appendChild(document.createElement('i')))
  const stopLevels = watch(() => recording.levels.slice(-bars.length), samples => {
    bars.forEach((bar, i) => {
      bar.style.height = `${3 + 11 * (samples[i] ?? 0)}px`
    })
  }, { immediate: true })
  function tick() {
    const seconds = Math.floor((performance.now() - recording.since) / 1000)
    el.dataset.elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  tick()
  const clock = window.setInterval(tick, 1000)
  return () => {
    window.clearInterval(clock)
    stopLevels()
    bars.forEach(bar => bar.remove())
  }
}
