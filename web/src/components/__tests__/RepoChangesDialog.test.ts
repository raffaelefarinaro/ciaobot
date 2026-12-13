// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
vi.mock('../../lib/api', () => ({ api: { get: vi.fn() } }))
import RepoChangesDialog from '../RepoChangesDialog.vue'
import { api } from '../../lib/api'

const ready = (over: Record<string, unknown>) => ({ state: 'ready', source: 'linked_checkout', staged: '', unstaged: '', untracked: [], truncated: false, ...over })
const dialog = () => document.querySelector('[role=dialog]') as HTMLElement
const all = (sel: string) => [...document.querySelectorAll(sel)].map(e => e.textContent)

function mountDialog(open = true, chatId = 'c1') {
  return mount(RepoChangesDialog, { attachTo: document.body, props: { open, chatId, title: 'Changes · app', subtitle: 'main · /r/app' } })
}

describe('RepoChangesDialog', () => {
  beforeEach(() => { vi.mocked(api.get).mockReset() })
  afterEach(() => { document.body.innerHTML = '' })

  it('reads nothing while closed and reads afresh on every open', async () => {
    vi.mocked(api.get).mockResolvedValue(ready({}))
    const wrapper = mountDialog(false)
    expect(api.get).not.toHaveBeenCalled()
    await wrapper.setProps({ open: true })
    await flushPromises()
    expect(api.get).toHaveBeenCalledWith('/api/chats/c1/worktree-changes')
    expect(dialog().textContent).toContain('No uncommitted changes.')
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('renders a patch as files, hunks and signed lines with counts', async () => {
    const staged = ['diff --git a/src/app.ts b/src/app.ts', 'index 1111111..2222222 100644', '--- a/src/app.ts', '+++ b/src/app.ts',
      '@@ -1,2 +1,2 @@', ' keep', '-old', '+new', '+more'].join('\n') + '\n'
    vi.mocked(api.get).mockResolvedValue(ready({ staged, untracked: ['new\nfile.txt'] }))
    const wrapper = mountDialog()
    await flushPromises()
    expect(all('.rcd-row--file')).toEqual(['src/app.ts +2 −1'])
    expect(dialog().textContent).not.toContain('index 1111111')
    expect(dialog().textContent).not.toContain('+++ b/src/app.ts')
    expect(all('.rcd-row--hunk')).toEqual(['@@ -1,2 +1,2 @@'])
    expect(all('.rcd-row--del')).toEqual(['−removed: old'])
    expect(all('.rcd-row--add')).toEqual(['+added: new', '+added: more'])
    expect(all('.rcd-row--ctx')).toEqual(['keep'])
    expect(all('.rcd-heading')).toEqual(['Staged +2 −1', 'Untracked'])
    expect(dialog().textContent).toContain('new\nfile.txt')
    wrapper.unmount()
  })

  it('renders patch text literally', async () => {
    vi.mocked(api.get).mockResolvedValue(ready({ unstaged: '<script>x</script>' }))
    const wrapper = mountDialog()
    await flushPromises()
    expect(all('.rcd-row--note')).toEqual(['<script>x</script>'])
    expect(dialog().querySelector('script')).toBeNull()
    wrapper.unmount()
  })

  it('shows truncation, unavailable and retry states without leaking errors', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('private host detail'))
      .mockResolvedValueOnce(ready({ truncated: true }))
    const wrapper = mountDialog()
    await flushPromises()
    expect(dialog().querySelector('[role=alert]')?.textContent).toContain('Could not read checkout changes')
    expect(dialog().textContent).not.toContain('private host detail')
    ;(dialog().querySelector('[role=alert] button') as HTMLButtonElement).click()
    await flushPromises()
    expect(dialog().textContent).toContain('Snapshot truncated')
    wrapper.unmount()

    vi.mocked(api.get).mockResolvedValue({ state: 'unavailable', reason: 'unsupported_checkout' })
    const other = mountDialog()
    await flushPromises()
    expect(dialog().textContent).toContain('cannot be read safely')
    other.unmount()
  })

  it('discards a read that lands after the chat changes', async () => {
    let resolve!: (value: unknown) => void
    vi.mocked(api.get).mockReturnValueOnce(new Promise(done => { resolve = done }) as ReturnType<typeof api.get>)
      .mockResolvedValueOnce(ready({}))
    const wrapper = mountDialog()
    await wrapper.setProps({ chatId: 'c2' })
    resolve(ready({ unstaged: 'stale' }))
    await flushPromises()
    expect(dialog().textContent).not.toContain('stale')
    expect(api.get).toHaveBeenLastCalledWith('/api/chats/c2/worktree-changes')
    wrapper.unmount()
  })

  it('closes from the close button', async () => {
    vi.mocked(api.get).mockResolvedValue(ready({}))
    const wrapper = mountDialog()
    await flushPromises()
    ;(dialog().querySelector('button[aria-label=Close]') as HTMLButtonElement).click()
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
  })
})
