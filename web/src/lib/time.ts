import { formatLocale } from '../i18n'

// Home needs only the wall clock. Keep elapsed-time labels on the routes that use them.
export function formatTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const now = new Date()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const hhmm = `${hh}:${mm}`
  if (d.toDateString() === now.toDateString()) return hhmm
  const md = d.toLocaleString(formatLocale.value, { month: 'short', day: 'numeric' })
  return `${md} ${hhmm}`
}
