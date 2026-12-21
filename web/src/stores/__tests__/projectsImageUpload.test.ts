// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const post = vi.hoisted(() => vi.fn())
vi.mock('../../lib/chatAttachments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/chatAttachments')>()),
  postFormWithProgress: post,
}))

import { useProjectStore } from '../projects'

const REF = `drop_${'e'.repeat(32)}`

// A HEIC photo the engine could not convert comes back from /images as a file
// reference with a notice: the store stages it as a file and tells the user.
describe('projects store image uploads', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    post.mockReset()
  })

  it('preserves both originals when pasted images have the same filename', async () => {
    post.mockResolvedValue({ status: 200, body: [{ ref: 'a' }, { ref: 'b' }] })
    const images = [new File(['a'], 'image.png'), new File(['b'], 'image.png')]
    await useProjectStore().uploadImagesUnstaged('c1', images)
    const form: FormData = post.mock.calls[0][1]
    expect(form.get('image0')).toBe(images[0])
    expect(form.get('image1')).toBe(images[1])
  })

  it('stages converted images, keeps an unconverted HEIC as a file and says so', async () => {
    post.mockResolvedValue({
      status: 200,
      body: [
        { ref: 'web_a.jpg', mime_type: 'image/jpeg', filename: 'IMG_1.HEIC' },
        { filename: 'IMG_2.HEIC', file_ref: { ref: REF, name: 'IMG_2.HEIC' }, notice: 'The agent can read it by path but cannot see it as an image: no converter.' },
      ],
    })
    const store = useProjectStore()
    const photos = [new File(['a'], 'IMG_1.HEIC'), new File(['b'], 'IMG_2.HEIC')]

    const result = await store.uploadImagesUnstaged('c1', photos)
    store.stageImageUpload('c1', result)

    expect(post.mock.calls[0][0]).toBe('/api/chats/c1/images')
    expect(result.refs).toEqual(['web_a.jpg'])
    expect(store.pendingImagesFor('c1')).toEqual(['web_a.jpg'])
    expect(store.pendingFilesFor('c1')).toEqual([{ ref: REF, name: 'IMG_2.HEIC' }])
    expect(store.toasts.map(t => [t.title, t.body, t.variant])).toEqual([
      ['IMG_2.HEIC attached as a file', 'The agent can read it by path but cannot see it as an image: no converter.', undefined],
    ])
  })

  it('names an image the engine refused in an error toast and stages only the rest', async () => {
    post.mockResolvedValue({
      status: 200,
      body: [
        { ref: 'web_ok.png', mime_type: 'image/png', filename: 'ok.png' },
        { filename: 'huge.png', error: 'file too large' },
      ],
    })
    const store = useProjectStore()

    const result = await store.uploadImagesUnstaged('c3', [new File(['a'], 'ok.png'), new File(['b'], 'huge.png')])
    store.stageImageUpload('c3', result)

    expect(result.refs).toEqual(['web_ok.png'])
    expect(result.failures).toEqual([{ filename: 'huge.png', error: 'file too large' }])
    expect(store.pendingImagesFor('c3')).toEqual(['web_ok.png'])
    expect(store.pendingFilesFor('c3')).toEqual([])
    expect(store.toasts.map(t => [t.title, t.body, t.variant, t.noFix])).toEqual([
      ['Could not attach huge.png', 'file too large', 'error', true],
    ])
  })

  it('names an image the engine refused for a comment too', async () => {
    post.mockResolvedValue({ status: 200, body: [{ filename: 'huge.png', error: 'file too large' }] })
    const store = useProjectStore()

    const refs = await store.uploadImageRefs('c4', [new File(['b'], 'huge.png')])

    expect(refs).toEqual([])
    expect(store.toasts.map(t => [t.title, t.body])).toEqual([['Could not attach huge.png', 'file too large']])
  })

  it('tells a comment upload that a HEIC photo it could not convert is not attached', async () => {
    post.mockResolvedValue({
      status: 200,
      body: [{ filename: 'IMG_2.HEIC', file_ref: { ref: REF, name: 'IMG_2.HEIC' }, notice: 'no converter' }],
    })
    const store = useProjectStore()

    // A chat of its own: staged files persist in localStorage across cases.
    const refs = await store.uploadImageRefs('c2', [new File(['b'], 'IMG_2.HEIC')])

    expect(refs).toEqual([])
    expect(store.pendingFilesFor('c2')).toEqual([])
    expect(store.toasts.map(t => t.title)).toEqual(['IMG_2.HEIC not attached'])
    expect(store.toasts[0].body).toContain('Comments take images only')
  })
})
