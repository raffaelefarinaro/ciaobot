// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { computed, effectScope, ref } from 'vue'
import { useFileComments } from '../useFileComments'
import { useProjectStore } from '../../stores/projects'

// A read-only CSV body: each cell is a td.csv-cell-wrap wrapping a span.csv-cell,
// the way CsvViewer renders it. A paragraph outside the table stands in for
// chrome the user clicks to dismiss the cell anchor.
let root: HTMLElement
let cellSpan: HTMLElement
let outside: HTMLElement

function selectCollapsedIn(node: Node): void {
  const range = document.createRange()
  range.setStart(node, 0)
  range.collapse(true)
  const sel = window.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
}

function cellRect(): DOMRect {
  return { top: 10, bottom: 30, left: 10, right: 60, width: 50, height: 20, x: 10, y: 10, toJSON: () => ({}) } as DOMRect
}

// jsdom lays nothing out: give the frame and body a real box so the cell is visible.
function frameRect(): DOMRect {
  return { top: 0, bottom: 1000, left: 0, right: 1000, width: 1000, height: 1000, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
}

function setup(source = '') {
  const container = document.createElement('div')
  const body = document.createElement('div')
  container.getBoundingClientRect = frameRect
  body.getBoundingClientRect = frameRect
  body.innerHTML = `
    <table><tbody><tr>
      <td class="csv-cell-wrap" data-row="1" data-col="0"><span class="csv-cell">alpha</span></td>
      <td class="csv-cell-wrap" data-row="1" data-col="1"><span class="csv-cell">beta</span></td>
    </tr></tbody></table>
    <p class="outside">Outside the table</p>
  `
  container.appendChild(body)
  root.appendChild(container)
  cellSpan = body.querySelector('td[data-col="0"] .csv-cell') as HTMLElement
  outside = body.querySelector('.outside') as HTMLElement

  const scope = effectScope()
  const comments = scope.run(() => useFileComments({
    path: () => 'data.csv',
    content: () => source,
    commentsForFile: computed(() => []),
    isCommentable: computed(() => true),
    containerEl: ref(container),
    bodyEl: ref(body),
    mdEl: ref(undefined),
    preEl: ref(undefined),
    preCodeEl: ref(undefined),
    scrollToHighlight: vi.fn(),
  }))!
  scopes.push(scope)
  return { comments, body }
}

const scopes: ReturnType<typeof effectScope>[] = []
beforeEach(() => {
  setActivePinia(createPinia())
  root = document.createElement('div')
  document.body.appendChild(root)
})

afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  window.getSelection()?.removeAllRanges()
  root.remove()
})

it('counts formatted phrases when mapping repeated rendered text back to source lines', () => {
  const { comments } = setup('**foo** bar\n\nfoo bar\n\nfoo bar')
  expect(comments.computeSelectionLines(document.createRange(), 'foo bar', 1)).toEqual({ start: 3, end: 3 })
})

it('keeps image changes local until save and discards them on cancel', () => {
  const { comments } = setup()
  const store = useProjectStore()
  store.activeChatId = 'chat'
  const id = store.addPendingComment({ path: 'data.csv', selection: 'alpha', comment: 'old', images: ['old-ref'] })
  const saved = store.fileCommentsFor('data.csv')[0]!
  comments.startEditComment(saved)
  expect(comments.editingCommentImageNames.value).toEqual([''])
  comments.editingCommentImages.value.splice(0, 1, 'discarded')
  comments.editingCommentImageNames.value = ['discarded.png']
  comments.cancelEditComment()
  expect(saved.images).toEqual(['old-ref'])
  expect(store.pendingComments[0]?.images).toEqual(['old-ref'])
  comments.startEditComment(saved)
  comments.editDraftText.value = '[image: new.png]'
  comments.editingCommentImages.value = ['new-ref']
  comments.editingCommentImageNames.value = ['new.png']
  comments.saveEditComment(id)
  expect(store.pendingComments[0]).toMatchObject({ comment: '[image: new.png]', images: ['new-ref'], imageNames: ['new.png'] })
  expect(store.fileCommentsFor('data.csv')[0]?.images).toEqual(['new-ref'])
  comments.startEditComment(store.fileCommentsFor('data.csv')[0]!)
  comments.editingCommentImageNames.value[0] = 'discarded.png'
  comments.cancelEditComment()
  expect(store.fileCommentsFor('data.csv')[0]?.imageNames).toEqual(['new.png'])
})

describe('useFileComments CSV cell anchor', () => {
  it('keeps the cell anchor when the click collapses the selection inside the same cell', () => {
    const { comments } = setup()
    comments.onCsvCellSelect({ row: 1, colIndex: 0, colHeader: 'name', value: 'alpha' }, cellRect())
    expect(comments.selectionAnchor.value).not.toBeNull()

    // A click on the cell collapses the document selection inside that cell.
    selectCollapsedIn(cellSpan.firstChild!)
    comments.onSelectionChange()

    expect(comments.selectionAnchor.value).not.toBeNull()
  })

  it('clears the cell anchor when a collapsed selection lands outside the table', () => {
    const { comments } = setup()
    comments.onCsvCellSelect({ row: 1, colIndex: 0, colHeader: 'name', value: 'alpha' }, cellRect())

    selectCollapsedIn(outside.firstChild!)
    comments.onSelectionChange()

    expect(comments.selectionAnchor.value).toBeNull()
  })
})
