import { expect, it } from 'vitest'
import { editCommentImages, insertCommentImage } from './commentImageTags'

it('inserts duplicate names in text order, after legacy refs', () => {
  const edit = insertCommentImage('See [image: shot.png]', ['', 'shot.png'], 4, 'shot.png')
  expect(edit.text).toBe('See [image: shot (2).png] [image: shot.png]')
  expect(edit.index).toBe(1)
  expect(edit.text.slice(edit.caret)).toBe(' [image: shot.png]')
})

it('keeps filenames on one line and avoids nesting a second tag inside the first', () => {
  const edit = insertCommentImage('[image: a]', ['a'], 3, 'b]\n.png')
  expect(edit.text).toBe('[image: a] [image: b__.png]')
  expect(edit.index).toBe(1)
})

it('expands a replacement spanning two image references without losing prose', () => {
  const text = 'a[image: x] and [image: y]b[image: z]'
  expect(editCommentImages(text, 'a[imnew y]b[image: z]', ['x', 'y', 'z'], 7))
    .toEqual({ text: 'anewb[image: z]', indices: [0, 1], caret: 4 })
  expect(editCommentImages(text, 'more ' + text, ['x', 'y', 'z'], 5)).toBeUndefined()
})

it('keeps adjacent similar tags and ignores unrelated literal examples', () => {
  const a = '[image: a.png]', b = '[image: b.png]'
  expect(editCommentImages(`${a} ${b}`, b, ['a.png', 'b.png'], 0)).toMatchObject({ text: b, indices: [0] })
  expect(editCommentImages(`${a} ${b}`, a, ['a.png', 'b.png'], a.length)).toMatchObject({ text: a, indices: [1] })
  expect(editCommentImages(`${a} ${b}`, a, ['a.png'], a.length)).toBeUndefined()
})

it('preserves a replacement with the same opening bracket', () => {
  expect(editCommentImages('[image: a.png]', '[link](url)', ['a.png'], 11, 0))
    .toEqual({ text: '[link](url)', indices: [0], caret: 11 })
})
