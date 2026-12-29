// Sending a message needs the spelling filter without loading the live transcript editor.
export type VoiceCorrection = { heard: string; intended: string }

export const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

// Never forward arbitrary discarded spans, identifiers, or whole phrases.
const spelling = /^\p{L}[\p{L}’'-]{1,23}$/u
const nonSpellings = new Set((
  'mon tue tues wed thu thur thurs fri sat sun monday tuesday wednesday thursday friday saturday sunday ' +
  'jan feb mar apr may jun jul aug sep sept oct nov dec january february march april june july august ' +
  'september october november december morning afternoon evening night tonight noon midnight midday ' +
  "am pm o'clock second minute hour day week month year zero one two three four five six seven eight " +
  'nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty ' +
  'forty fifty sixty seventy eighty ninety hundred thousand million billion trillion first third fourth ' +
  'fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth ' +
  'seventeenth eighteenth nineteenth twentieth thirtieth'
).split(' '))

function isSpelling(word: string) {
  return spelling.test(word) && !unspaced.test(word)
    && !word.toLowerCase().replaceAll('’', "'").split('-').some(part => nonSpellings.has(part))
}

// Both spellings have already passed the 24-letter limit. Require at least
// 60% of the longer one to appear in order, allowing phonetic insertions.
function similar(heard: string, intended: string): boolean {
  const a = [...heard.toLowerCase()], b = [...intended.toLowerCase()]
  const row = new Uint8Array(b.length + 1)
  for (const letter of a) {
    let diagonal = 0
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]
      row[j] = letter === b[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1])
      diagonal = above
    }
  }
  return row[b.length] >= 0.6 * Math.max(a.length, b.length)
}

export function spellingHints(text: string, corrections: VoiceCorrection[]) {
  const sent = new Set(text.match(/[\p{L}\p{N}’'_-]+/gu))
  return corrections.filter(({ heard, intended }) =>
    isSpelling(heard) && isSpelling(intended)
    && sent.has(intended) && !sent.has(heard) && similar(heard, intended),
  ).slice(-8)
}
