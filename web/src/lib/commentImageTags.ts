/** Only names recorded by an upload are references. Literal examples in prose
 * and older comments with unlabelled thumbnails must not gain an association. */
export function commentImageTags(text: string, names: string[]) {
  return names.map((name, index) => {
    const token = `[image: ${name}]`
    const start = name ? text.indexOf(token) : -1
    return { start, end: start + token.length, index }
  }).filter(tag => tag.start >= 0)
}

export function insertCommentImage(text: string, names: string[], caret: number, filename: string) {
  const tags = commentImageTags(text, names)
  const inside = tags.find(tag => tag.start < caret && caret < tag.end)
  const pos = inside?.end ?? caret
  const name = filename.replace(/[[\]\r\n]/g, '_') || 'image.png'
  let label = name
  for (let i = 2; text.includes(`[image: ${label}]`); i++) {
    label = name.replace(/(\.[^.]+)?$/, ext => ` (${i})${ext}`)
  }
  const before = text.slice(0, pos)
  const after = text.slice(pos)
  const prefix = `${before}${/\S$/.test(before) ? ' ' : ''}[image: ${label}]`
  const index = tags.find(tag => tag.start >= pos)?.index ?? names.length
  return { text: prefix + (/^\S/.test(after) ? ' ' : '') + after, index, label, caret: prefix.length }
}

/** Anchor the diff at the browser's post-input caret. Adjacent placeholders
 * share a prefix, so a text-only diff can attribute a deletion to the wrong one. */
export function editCommentImages(previous: string, next: string, names: string[], caret: number, selectionStart = caret) {
  if (!names.length || previous === next) return
  let start = 0
  const limit = Math.min(selectionStart, caret)
  while (start < limit && previous[start] === next[start]) start++
  let end = previous.length
  let cursor = next.length
  while (end > start && cursor > caret && previous[end - 1] === next[cursor - 1]) {
    end--
    cursor--
  }
  const hit = commentImageTags(previous, names).filter(tag => start < tag.end && end > tag.start)
  if (!hit.length) return
  const first = hit[0]!
  const last = hit[hit.length - 1]!
  const prefix = previous.slice(0, Math.min(start, first.start)) + next.slice(start, cursor)
  return {
    text: prefix + previous.slice(Math.max(end, last.end)),
    indices: hit.map(tag => tag.index),
    caret: prefix.length,
  }
}
