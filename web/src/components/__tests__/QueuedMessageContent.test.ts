// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import QueuedMessageContent from '../QueuedMessageContent.vue'
import { composeAttachmentBlock } from '../../lib/chatAttachments'
import { formatChatComments, formatFileComments } from '../../lib/commentContext'
import { useFileViewerStore } from '../../stores/fileViewer'

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('QueuedMessageContent', () => {
  it('draws composer-style image, comment and file chips above the typed text', () => {
    const chat = formatChatComments([{
      messageRole: 'assistant', paragraphIndex: 0,
      selection: 'the answer is 4', comment: 'is that right?',
    }])
    const file = formatFileComments([{
      path: 'notes/plan.md', selection: 'ship on Friday', comment: 'check the date', lineStart: 3,
    }])
    const attachments = composeAttachmentBlock([{ ref: 'drop_' + 'a'.repeat(32), name: 'brief.pdf' }])
    const wrapper = mount(QueuedMessageContent, {
      props: {
        chatId: 'chat-1',
        images: ['shot.png'],
        clamped: true,
        text: `${file}\n${chat}\n\n[Image 1] compare these\n\n${attachments}`,
      },
    })

    const images = wrapper.findAll('.queued-attachments .image-preview')
    expect(images).toHaveLength(1)
    expect(images[0].get('.comment-chip-note').text()).toBe('Image 1')
    expect(images[0].get('img').attributes('src')).toBe('/api/images/shot.png')
    expect(images[0].find('.comment-chip-remove').exists()).toBe(false)
    expect(images[0].find('.image-status-space').exists()).toBe(false)

    const comments = wrapper.findAll('.queued-attachments .comment-chip:not(.image-preview):not(.file-chip)')
    expect(comments).toHaveLength(2)
    expect(comments[0].get('.comment-chip-file').text()).toBe('notes/plan.md (line 3)')
    expect(comments[0].get('.comment-chip-note').text()).toBe('check the date')
    expect(comments[0].attributes('title')).toContain('ship on Friday')
    expect(comments[1].get('.comment-chip-quote').text()).toBe('"the answer is 4"')
    expect(comments[1].get('.comment-chip-note').text()).toBe('is that right?')

    const fileChip = wrapper.get('.queued-attachments .file-chip')
    expect(fileChip.text()).toContain('brief.pdf')
    expect(fileChip.find('.comment-chip-remove').exists()).toBe(false)

    expect(wrapper.get('.queued-text').text()).toBe('[Image 1] compare these')
    expect(wrapper.get('.queued-text').classes()).toContain('queued-text--clamped')
    expect(wrapper.text()).not.toContain('<user-comment-reference>')
    expect(wrapper.text()).not.toContain('Attached files:')
  })

  it('keeps plain queued text without an attachment row', () => {
    const wrapper = mount(QueuedMessageContent, { props: { text: 'second thing that has to wait' } })
    expect(wrapper.find('.queued-attachments').exists()).toBe(false)
    expect(wrapper.get('.queued-text').text()).toBe('second thing that has to wait')
    expect(wrapper.get('.queued-text').classes()).not.toContain('queued-text--clamped')
  })

  it('opens a queued image chip in the viewer with the chat id', async () => {
    const wrapper = mount(QueuedMessageContent, {
      props: { text: 'look', images: ['shot.png'], chatId: 'chat-1' },
    })
    const viewer = useFileViewerStore()
    const spy = vi.spyOn(viewer, 'openImageUrl').mockResolvedValue()
    await wrapper.get('.image-preview .comment-chip-body').trigger('click')
    expect(spy).toHaveBeenCalledWith('/api/images/shot.png', 'shot.png', 'chat-1')
  })
})
