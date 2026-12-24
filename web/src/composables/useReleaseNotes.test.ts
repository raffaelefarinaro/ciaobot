// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { api } from '../lib/api'
import { askConfirm, pendingConfirm } from '../lib/confirm'
import type { PackageStatus } from '../lib/types'
import { useReleaseNotes } from './useReleaseNotes'

const status = ref<PackageStatus | null>(null)
let wrapper: ReturnType<typeof mount>
function start() {
  vi.spyOn(api, 'get').mockResolvedValue({ installation: { status: 'completed' } })
  wrapper = mount({
    setup() { useReleaseNotes(() => status.value) },
    render: () => null,
  }, { attachTo: document.body })
}
async function check(current_version: string, mode = 'installer') {
  status.value = { current_version, mode, latest_version: '4.0.0' }
  await flushPromises()
  await vi.dynamicImportSettled()
}
afterEach(() => {
  pendingConfirm.value?.resolve(false)
  wrapper.unmount()
  status.value = null
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('installed release notes', () => {
  it('silently establishes a baseline, then offers only numeric upgrades once', async () => {
    start()
    await check('2.9.0')
    await check('2.9.0')
    await check('2.8.0')
    await check('2.9.0')
    await check('3.0.0', 'editable')
    await check('3.0.0', 'dev')
    await check('3.0.0rc1')
    expect(api.get).not.toHaveBeenCalled()
    await check('2.10.0', 'uv_tool')
    expect(pendingConfirm.value?.title).toContain('2.10.0')
    pendingConfirm.value!.resolve(false)
    await check('2.10.0')
    expect(pendingConfirm.value).toBeNull()
  })

  it('recognizes an update advertised before tracking began and links the installed version', async () => {
    localStorage.setItem('ciao-update-toast-seen-version', '2.2.0')
    start()
    const dialog = mount(ConfirmDialog, { attachTo: document.body })
    try {
      await check('2.2.0', 'bundled_app')
      const link = dialog.get('[role="dialog"] a')
      expect(link.text()).toBe('See what’s possible now')
      expect(link.attributes('href')).toBe('https://www.raffaelefarinaro.com/ciaobot/releases.html#v2-2-0')
      expect(link.attributes('target')).toBe('_blank')
      await link.trigger('click')
      expect(pendingConfirm.value).toBeNull()
    } finally { dialog.unmount() }
  })

  it('leaves setup and an outstanding confirmation alone', async () => {
    start()
    await check('2.1.0')
    vi.mocked(api.get).mockResolvedValueOnce({ installation: { status: 'in_progress' } })
    await check('2.2.0')
    expect(pendingConfirm.value).toBeNull()
    void askConfirm('Keep me')
    await check('2.3.0')
    expect(pendingConfirm.value?.message).toBe('Keep me')
  })

  it('waits for the foreground and rechecks availability after a dialog closes', async () => {
    start()
    await check('2.1.0')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await check('2.2.0')
    expect(pendingConfirm.value).toBeNull()
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    await vi.dynamicImportSettled()
    expect(pendingConfirm.value?.title).toContain('2.2.0')
    pendingConfirm.value!.resolve(false)
    const other = document.createElement('dialog')
    other.open = true
    document.body.append(other)
    try {
      await check('2.3.0')
      expect(pendingConfirm.value).toBeNull()
    } finally { other.remove() }
    await check('2.3.0')
    expect(pendingConfirm.value?.title).toContain('2.3.0')
  })
})
