// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ComposerAttachmentChip from '../ComposerAttachmentChip.vue'

describe('ComposerUploadProgress', () => {
  const name = 'brief.pdf'
  const upload = { id: 1, itemId: 4, label: name, loaded: 42, total: 100 }

  it('never drains on stale progress or shows completion before confirmation', async () => {
    const w = mount(ComposerAttachmentChip, { props: { name, upload } })
    const fill = () => w.get<HTMLElement>('.upload-water').element.style.getPropertyValue('--fill')
    await w.setProps({ upload: { ...upload, loaded: 25 } })
    expect(fill()).toBe('42%')
    await w.setProps({ upload: { ...upload, loaded: 100 } })
    expect(fill()).toBe('100%')
    await w.setProps({ upload })
    expect(fill()).toBe('100%')
    expect(w.get('[role="status"]').text()).toBe('Processing brief.pdf…')
    await w.setProps({ upload: { ...upload, id: 2, total: 0, loaded: 0 } })
    expect(fill()).toBe('0%')
  })

  it('keeps the staged file removable and updates its own pill until settled', async () => {
    const w = mount(ComposerAttachmentChip, { props: { name, upload } })
    expect(w.get('.file-chip-name').text()).toBe(name)
    expect(w.get('.composer-upload-pct').text()).toBe('42%')
    expect(w.get<HTMLElement>('.upload-water').element.style.getPropertyValue('--fill')).toBe('42%')
    expect(w.get('[role="status"]').text()).toBe('Loading brief.pdf…')
    expect(w.get('progress').attributes('aria-label')).toBe('Loading brief.pdf…')
    expect(w.get<HTMLProgressElement>('progress').element.value).toBe(42)
    await w.get('button').trigger('click')
    expect(w.emitted('remove')).toHaveLength(1)
    await w.setProps({ upload: undefined })
    expect(w.find('progress').exists()).toBe(false)
    expect(w.find('.composer-upload-ready').exists()).toBe(false)
    await w.setProps({ uploaded: true })
    expect(w.get('.composer-upload-ready').text()).toBe('brief.pdf: Completed')
    expect(w.get('.file-chip-name').text()).toBe(name)
  })

  it('keeps a nearly complete transfer distinct from processing', () => {
    const w = mount(ComposerAttachmentChip, { props: { name, upload: { ...upload, loaded: 999, total: 1000 } } })
    expect(w.get('.composer-upload-pct').text()).toBe('99%')
    expect(w.find('.composer-upload-ready').exists()).toBe(false)
  })

  it.each([0, 100])('shows indeterminate processing for %i total bytes after transfer', total => {
    const w = mount(ComposerAttachmentChip, { props: { name, upload: { ...upload, loaded: total, total } } })
    expect(w.get('[role="status"]').text()).toBe('Processing brief.pdf…')
    expect(w.get('progress').attributes('value')).toBeUndefined()
    expect(w.text()).not.toContain('100%')
  })
})
