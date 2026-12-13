const maxPairs = 64
const maxLength = 100

export function voiceAliases(text: string, projectName = '') {
  const pairs = new Map<string, [string, string]>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const [heard, intended, extra] = line.split('=').map(part => part.trim())
    if (!heard || !intended || extra !== undefined) return { error: 'Use one heard = intended pair per line.' }
    if ([...heard].length > maxLength || [...intended].length > maxLength) {
      return { error: `Use up to ${maxLength} characters on each side.` }
    }
    const key = heard.toLowerCase()
    if (pairs.has(key)) return { error: 'List each heard phrase only once.' }
    if (pairs.size === maxPairs) return { error: `Use up to ${maxPairs} pairs.` }
    pairs.set(key, [heard, intended])
  }
  // Native matching ignores case. User spellings always take priority.
  const name = projectName.trim()
  const key = name.toLowerCase()
  if (name && [...name].length <= maxLength && pairs.size < maxPairs && !pairs.has(key)) {
    pairs.set(key, [name, name])
  }
  return { aliases: Object.fromEntries(pairs.values()) }
}
