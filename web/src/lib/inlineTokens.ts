/** Finds `@` and `/` references in plain text. Shared by sent bubbles and composers. */
const start = /(?:^|[\s([“‘"'])([@/])(?=\S)/gu
const end = /^(?:$|\s|[.,;:!?…)\]”’"']+(?=$|\s))/u
const taskToken = /^@task\/[a-zA-Z0-9_-]+/
const firstWord = /^([@/][^\s.,;:!?…)\]”’"']*)/u

/** Known tokens by first word, longest first once `sortTokens` has run. */
export type TokenIndex = Map<string, string[]>

export function addToken(index: TokenIndex, token: string) {
  // Vault paths can include spaces. Index by first word and prefer the
  // longest exact match so a short filename never steals a longer one.
  const key = firstWord.exec(token)![0]
  const list = index.get(key) ?? []
  list.push(token)
  index.set(key, list)
}

export function sortTokens(index: TokenIndex) {
  for (const list of index.values()) list.sort((a, b) => b.length - a.length)
}

/** Standing references in order. A task token is returned even when unknown. */
export function* findTokens(text: string, index: TokenIndex): Generator<{ start: number; token: string }> {
  let cursor = 0
  for (const match of text.matchAll(start)) {
    const at = match.index! + match[0].length - 1
    if (at < cursor) continue
    const rest = text.slice(at)
    const token = index.get(firstWord.exec(rest)![0])?.find(value =>
      rest.startsWith(value) && end.test(rest.slice(value.length)),
    ) ?? taskToken.exec(rest)?.[0]
    if (!token || !end.test(rest.slice(token.length))) continue
    yield { start: at, token }
    cursor = at + token.length
  }
}

/** Same length, with code spans and fences blanked: a sent message keeps them literal. */
export function maskCode(text: string): string {
  return text.includes('`') ? text.replace(/(`+)(?!`)[\s\S]*?(?:(?<!`)\1(?!`)|$)/g, code =>
    code.startsWith('```') || (code.length > 1 && code.endsWith('`')) ? 'x'.repeat(code.length) : code) : text
}
