import { describe, expect, it, vi } from 'vitest'

import {
  composeAttachmentBlock,
  formatAttachedFilePath,
  importDesktopDrop,
  isImageUpload,
  parseImageUploadResults,
  postFormWithProgress,
  splitAttachmentBlock,
  uploadChatAttachments,
} from './chatAttachments'

class FakeXhr {
  method = ''
  url = ''
  sent: unknown = null
  status = 0
  responseText = ''
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null

  open(method: string, url: string): void {
    this.method = method
    this.url = url
  }

  send(body: unknown): void {
    this.sent = body
  }

  respond(status: number, body: unknown): void {
    this.status = status
    this.responseText = JSON.stringify(body)
    this.onload?.()
  }

  progress(loaded: number, total: number): void {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total })
  }
}

const REF = `drop_${'a'.repeat(32)}`

describe('formatAttachedFilePath', () => {
  it('keeps a path with spaces together as one prompt token', () => {
    expect(formatAttachedFilePath('/Users/ada/Project notes/notes.md'))
      .toBe('`/Users/ada/Project notes/notes.md`')
  })

  it('does not alter a filename containing a backtick', () => {
    expect(formatAttachedFilePath('/Users/ada/a`b.md'))
      .toBe('"/Users/ada/a`b.md"')
  })
})

describe('postFormWithProgress', () => {
  it('reports upload progress and resolves with the parsed body', async () => {
    const xhr = new FakeXhr()
    const onProgress = vi.fn()
    const promise = postFormWithProgress('/api/x', new FormData(), onProgress, () => xhr as unknown as XMLHttpRequest)
    xhr.progress(50, 100)
    expect(onProgress).toHaveBeenCalledWith(50, 100)
    xhr.respond(200, { a: 1 })
    await expect(promise).resolves.toEqual({ status: 200, body: { a: 1 } })
    expect(xhr.method).toBe('POST')
    expect(xhr.url).toBe('/api/x')
  })

  it('rejects when the connection drops', async () => {
    const xhr = new FakeXhr()
    const promise = postFormWithProgress('/api/x', new FormData(), () => {}, () => xhr as unknown as XMLHttpRequest)
    xhr.onerror?.()
    await expect(promise).rejects.toThrow(/interrupted/)
  })

  it('a non-JSON body resolves as an empty object', async () => {
    const xhr = new FakeXhr()
    const promise = postFormWithProgress('/api/x', new FormData(), () => {}, () => xhr as unknown as XMLHttpRequest)
    xhr.status = 500
    xhr.responseText = '<html>proxy error</html>'
    xhr.onload?.()
    await expect(promise).resolves.toEqual({ status: 500, body: {} })
  })
})

it('keeps Finder selection positions with the server image references', async () => {
  const response = new Response(JSON.stringify({
    image_refs: ['converted', 'original'], image_source_indices: [2, 4],
  }))
  const result = await importDesktopDrop('grant', { chatId: 'c', projectId: 'p' }, async () => response)
  expect(result.imageRefs).toEqual(['converted', 'original'])
  expect(result.imageSourceIndices).toEqual([2, 4])
})

describe('uploadChatAttachments', () => {
  it('returns named files and drops malformed refs', async () => {
    const post = vi.fn(async () => ({
      status: 200,
      body: { file_refs: [{ ref: REF, name: 'brief.pdf' }, { ref: 'bad' }] },
    }))
    const result = await uploadChatAttachments('chat-1', [new File(['x'], 'brief.pdf')], undefined, post)
    expect(result.files).toEqual([{ ref: REF, name: 'brief.pdf' }])
    expect(result.imageRefs).toEqual([])
  })

  it('surfaces the server error', async () => {
    const post = vi.fn(async () => ({ status: 409, body: { error: 'no folder' } }))
    await expect(uploadChatAttachments('chat-1', [new File(['x'], 'a.md')], undefined, post))
      .rejects.toThrow('no folder')
  })
})

describe('isImageUpload', () => {
  it('sends an iPhone photo with an empty or generic type as an image', () => {
    expect(isImageUpload(new File(['x'], 'IMG_0001.HEIC', { type: '' }))).toBe(true)
    expect(isImageUpload(new File(['x'], 'photo.heif', { type: 'application/octet-stream' }))).toBe(true)
    expect(isImageUpload(new File(['x'], 'burst.heics', { type: '' }))).toBe(true)
    expect(isImageUpload(new File(['x'], 'photo.heic', { type: 'image/heic' }))).toBe(true)
    expect(isImageUpload(new File(['x'], 'shot.png', { type: 'image/png' }))).toBe(true)
  })

  it('leaves documents and look-alike names to the file path', () => {
    expect(isImageUpload(new File(['x'], 'brief.pdf', { type: 'application/pdf' }))).toBe(false)
    expect(isImageUpload(new File(['x'], 'heic-notes.md', { type: '' }))).toBe(false)
  })
})

describe('parseImageUploadResults', () => {
  it('splits image refs from a HEIC photo kept as a file, and keeps its notice', () => {
    const result = parseImageUploadResults([
      { ref: 'web_1.jpg', mime_type: 'image/jpeg', filename: 'IMG_1.HEIC' },
      { filename: 'IMG_2.HEIC', file_ref: { ref: REF, name: 'IMG_2.HEIC' }, notice: 'kept as a file' },
      { filename: 'bad.tiff', error: 'Unsupported image format: .tiff' },
    ])
    expect(result.refs).toEqual(['web_1.jpg'])
    expect(result.imageSourceIndices).toEqual([0])
    expect(result.files).toEqual([{ ref: REF, name: 'IMG_2.HEIC' }])
    expect(result.notices).toEqual([{ filename: 'IMG_2.HEIC', message: 'kept as a file' }])
    expect(result.failures).toEqual([{ filename: 'bad.tiff', error: 'Unsupported image format: .tiff' }])
  })

  it('reports an image the engine refused with HTTP 200, by name and reason', () => {
    expect(parseImageUploadResults([{ error: 'refused' }, { ref: 'b' }], 2).imageSourceIndices).toEqual([1])
    expect(parseImageUploadResults([{ ref: 'b' }], 2).imageSourceIndices).toBeUndefined()
    const result = parseImageUploadResults([
      { ref: 'web_1.png', mime_type: 'image/png', filename: 'ok.png' },
      { filename: 'huge.png', error: 'file too large' },
    ])
    expect(result.refs).toEqual(['web_1.png'])
    expect(result.failures).toEqual([{ filename: 'huge.png', error: 'file too large' }])
  })

  it('keeps a refused image reported when the engine sends no usable name or reason', () => {
    expect(parseImageUploadResults([{ error: '' }, { filename: 'a`b\n.png', error: 7 }]).failures).toEqual([
      { filename: 'file', error: 'The engine could not store this image.' },
      { filename: 'a b .png', error: 'The engine could not store this image.' },
    ])
  })

  it('does not count a HEIC photo kept as a file as a failure', () => {
    const result = parseImageUploadResults([
      { filename: 'IMG_2.HEIC', file_ref: { ref: REF, name: 'IMG_2.HEIC' }, notice: 'kept as a file' },
    ])
    expect(result.failures).toEqual([])
    expect(result.files).toHaveLength(1)
  })

  it('reads a non-array body as empty', () => {
    expect(parseImageUploadResults({ error: 'x' })).toEqual({ refs: [], imageSourceIndices: [], files: [], notices: [], failures: [] })
  })
})

describe('composeAttachmentBlock / splitAttachmentBlock', () => {
  it('round-trips the token form', () => {
    const block = composeAttachmentBlock([{ ref: REF, name: 'brief.pdf' }])
    expect(splitAttachmentBlock(`Summarise\n\n${block}`)).toEqual({
      text: 'Summarise',
      attachments: [{ name: 'brief.pdf', ref: REF, path: null }],
    })
  })

  it('reads the engine-expanded path form', () => {
    const content = 'Summarise\n\nAttached files:\n- my brief.pdf: `/Users/a/Project x/my brief.pdf`\n- b.md: `C:\\v\\b.md`'
    const parsed = splitAttachmentBlock(content)
    expect(parsed.text).toBe('Summarise')
    expect(parsed.attachments).toEqual([
      { name: 'my brief.pdf', ref: null, path: '/Users/a/Project x/my brief.pdf' },
      { name: 'b.md', ref: null, path: 'C:\\v\\b.md' },
    ])
  })

  it('a files-only message has empty text', () => {
    const block = composeAttachmentBlock([{ ref: REF, name: 'brief.pdf' }])
    expect(splitAttachmentBlock(block).text).toBe('')
  })

  it('leaves text without a block, or with a malformed line, untouched', () => {
    const plain = 'just a note'
    expect(splitAttachmentBlock(plain)).toEqual({ text: plain, attachments: [] })
    const malformed = 'Hi\n\nAttached files:\n- brief.pdf: not a path'
    expect(splitAttachmentBlock(malformed)).toEqual({ text: malformed, attachments: [] })
  })

  it('returns quickly for a long message without a block', () => {
    const input = 'a' + ' '.repeat(50000) + 'b'
    expect(splitAttachmentBlock(input)).toEqual({ text: input, attachments: [] })
  })

  it('sanitises a name with a backtick or newline', () => {
    expect(composeAttachmentBlock([{ ref: REF, name: 'a`b\nc.md' }]))
      .toContain('- a b c.md: `')
  })
})

describe('composeAttachmentBlock for files used in place', () => {
  it('sends the engine-validated path, which outlives the opaque ref', async () => {
    const { composeAttachmentBlock: compose, splitAttachmentBlock: split } = await import('./chatAttachments')
    const ref = `drop_${'c'.repeat(32)}`
    const block = compose([
      { ref, name: 'Q3 data/', inPlace: true, path: '/Users/me/Q3 data' },
      { ref, name: 'copy.md' },
    ])
    expect(block).toBe(`Attached files:\n- Q3 data/: \`/Users/me/Q3 data\`\n- copy.md: \`ciao-drop:${ref}\``)
    expect(split(block).attachments.map(a => a.path)).toEqual(['/Users/me/Q3 data', null])
  })
})
