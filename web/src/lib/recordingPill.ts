import './recordingPill.css'

export function attachRecordingPill(el: HTMLElement, recording: { since: number }) {
  el.classList.add('recording-pill')
  function tick() {
    const seconds = Math.floor((performance.now() - recording.since) / 1000)
    el.dataset.elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  tick()
  const clock = window.setInterval(tick, 1000)
  return () => window.clearInterval(clock)
}
