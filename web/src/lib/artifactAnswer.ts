import type { InputAnswers, InputRequest } from './types'

// Mirror validate_input_answers. Never stringify or forward the frame's object:
// structured clone allows cycles, sparse arrays and non-JSON values.
export function artifactAnswers(input: InputRequest, raw: unknown): InputAnswers | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) return null
  for (const key in raw) {
    if (!input.fields.some(field => field.id === key)) return null
  }
  const result: InputAnswers = Object.create(null)
  for (const field of input.fields) {
    if (!Object.prototype.hasOwnProperty.call(raw, field.id)) {
      if (field.required || field.min) return null
      continue
    }
    const value = (raw as Record<string, unknown>)[field.id]
    const choices = field.choices ?? []
    if (field.kind === 'multi') {
      if (!Array.isArray(value) || value.length < (field.min ?? (field.required ? 1 : 0)) ||
          value.length > (field.max ?? choices.length)) return null
      const ordered = choices.filter(c => value.includes(c.id)).map(c => c.id)
      if (ordered.length !== value.length) return null
      if (ordered.length) result[field.id] = ordered
    } else if (field.kind === 'single') {
      if (value === '' && !field.required) continue
      if (typeof value !== 'string' || !choices.some(c => c.id === value)) return null
      result[field.id] = value
    } else {
      if (typeof value !== 'string' || value.length > 4000 ||
          /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/u.test(value)) return null
      const text = value.trim()
      if ((!text && field.required) || [...text].length > 2000) return null
      if (text) result[field.id] = text
    }
  }
  return result
}
