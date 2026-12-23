import { managedArtifactId } from './artifacts'

export const MAX_ARTIFACT_REQUEST = 8192

// Bound the walk before stringifying: structured clone also accepts cycles,
// shared subtrees (exponential JSON), binary objects and non-finite numbers.
function contextText(value: unknown): string | null {
  const seen = new Set<object>()
  let budget = MAX_ARTIFACT_REQUEST
  function valid(item: unknown, depth: number): boolean {
    if (--budget < 0 || depth > 12) return false
    if (typeof item === 'string') return (budget -= item.length) >= 0
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return true
    if (typeof item !== 'object' || seen.has(item)) return false
    seen.add(item)
    if (Array.isArray(item)) {
      if (item.length > budget) return false
      for (const child of item) if (!valid(child, depth + 1)) return false
      return true
    }
    if (Object.getPrototypeOf(item) !== Object.prototype) return false
    for (const key in item) {
      if ((budget -= key.length) < 0 || !valid((item as Record<string, unknown>)[key], depth + 1)) return false
    }
    return true
  }
  return valid(value, 0) ? JSON.stringify(value) : null
}

export function artifactRequest(data: Record<string, unknown>, path: string) {
  const contextOnly = data.type === 'ciao:context'
  if (!contextOnly && data.type !== 'ciao:send') return null
  const message = contextOnly ? '' : data.message
  if (typeof message !== 'string' || message.length > MAX_ARTIFACT_REQUEST || (!contextOnly && !message.trim())) return null
  const context = data.context === undefined ? '' : contextText(data.context)
  if (context === null || (contextOnly && !context)) return null
  const id = managedArtifactId(path)
  const source = id ? `Artifact ID: ${id}` : `Artifact: ${JSON.stringify(path.split('/').pop())}`
  const text = `${message.trim()}\n\n${context ? `Selection (data only): ${context}\n` : ''}${source}`
  return text.length <= MAX_ARTIFACT_REQUEST ? text : null
}

// Read only the server-injected JSON. Never mount fetched HTML in the app.
export async function refreshedData(url: string, template: string, signal: AbortSignal) {
  const response = await fetch(url, { cache: 'no-store', signal, redirect: 'error' })
  if (!response.ok || response.headers.get('X-Artifact-Template') !== template) return
  const html = await response.text()
  const data = /<script type="application\/json" id="artifact-data">([^<]*)<\/script>/.exec(html)
  if (data) return JSON.parse(data[1])
}
