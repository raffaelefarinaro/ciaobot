import { splitAttachmentBlock, type MessageAttachment } from './chatAttachments'

/** One comment reference carried by a composed user message. */
export interface QueuedComment {
  kind: 'chat' | 'file'
  source: string
  selection: string
  comment: string
}

export interface QueuedMessageParts {
  /** The typed message without comment-reference blocks or the attached-files block. */
  text: string
  comments: QueuedComment[]
  attachments: MessageAttachment[]
}

const REFERENCE_BLOCK = /<user-comment-reference>([\s\S]*?)<\/user-comment-reference>/g
const CHAT_SOURCE = /^(?:(?:user|assistant) message(?:, paragraph \d+)?|paragraph \d+)$/

function tag(block: string, name: string): string {
  const match = new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`).exec(block)
  return match ? match[1] : ''
}

function commentText(value: string): string {
  return value.replace(/^\n+|\n+$/g, '').trim()
}

/**
 * Split the composed wire text back into the pieces the composer staged:
 * comment references, attached files and the typed prompt. The engine still
 * receives the full text; this is only the preview a queued row draws, so its
 * chips match the composer's image, comment and file chips.
 */
export function parseQueuedMessage(raw: string): QueuedMessageParts {
  const { text: withoutFiles, attachments } = splitAttachmentBlock(raw || '')
  const comments: QueuedComment[] = []
  const text = withoutFiles.replace(REFERENCE_BLOCK, (_, body: string) => {
    const source = commentText(tag(body, 'reference-source'))
    const selection = commentText(tag(body, 'quoted-text'))
    const comment = commentText(tag(body, 'user-comment'))
    if (!source && !selection && !comment) return ''
    const kind = !source || CHAT_SOURCE.test(source) ? 'chat' : 'file'
    comments.push({ kind, source, selection, comment })
    return ''
  }).trim()
  return { text, comments, attachments }
}
