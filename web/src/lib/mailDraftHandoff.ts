import { t } from '../i18n'
import type { MailDraft } from './types'

const mailbox = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/
const bytes = (text: string) => new TextEncoder().encode(text).length
const printable = (text: string, body = false) =>
  [...text].every(c => c === ' ' || (body && c === '\n') || !/[\p{C}\p{Z}]/u.test(c))
const textOK = (text: string, max: number, body = false) =>
  !!text.trim() && bytes(text) <= max && printable(body ? text.replace(/\r\n/g, '\n') : text, body)
const addressOK = (text: string) => textOK(text, 254) && mailbox.test(text)

export type MailDraftErrors = Partial<Record<keyof MailDraft, string>>

export function validateMailDraft(draft: MailDraft): MailDraftErrors {
  const errors: MailDraftErrors = {}
  if (!addressOK(draft.from_account)) errors.from_account = t('Enter one simple mailbox address, up to 254 bytes.')
  for (const field of ['to', 'cc', 'bcc'] as const) {
    if ((field === 'to' && !draft.to.length) || draft[field].some(v => !addressOK(v))) {
      errors[field] = t('Enter one simple mailbox per field, up to 254 bytes.')
    }
  }
  if (draft.to.length + draft.cc.length + draft.bcc.length > 20) errors.to = t('Use at most 20 recipients in total.')
  if (!textOK(draft.subject, 256)) errors.subject = t('Enter a subject up to 256 bytes without line breaks or control characters.')
  if (!textOK(draft.body, 12000, true)) errors.body = t('Enter a body up to 12,000 bytes without control characters.')
  if (draft.attachments.length > 10 || draft.attachments.some(name =>
    !textOK(name, 255) || name === '.' || name === '..' || /[/\\]/.test(name))) {
    errors.attachments = t('Use up to 10 filenames, each up to 255 bytes, without paths.')
  }
  return errors
}

export function isMailDraft(value: unknown): value is MailDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const d = value as Record<string, unknown>
  const keys = ['from_account', 'to', 'cc', 'bcc', 'subject', 'body', 'attachments']
  if (Object.keys(d).length !== keys.length || keys.some(k => !(k in d))) return false
  if (!['from_account', 'subject', 'body'].every(k => typeof d[k] === 'string')) return false
  if (!['to', 'cc', 'bcc', 'attachments'].every(k => Array.isArray(d[k]) && (d[k] as unknown[]).every(v => typeof v === 'string'))) return false
  return Object.keys(validateMailDraft(d as unknown as MailDraft)).length === 0
}

export function cloneMailDraft(draft: MailDraft): MailDraft {
  return { ...draft, to: [...draft.to], cc: [...draft.cc], bcc: [...draft.bcc], attachments: [...draft.attachments] }
}

export function formatMailDraft(draft: MailDraft): string {
  return `From: ${draft.from_account}\nTo: ${draft.to.join(', ')}\nCc: ${draft.cc.join(', ')}\nBcc: ${draft.bcc.join(', ')}\nSubject: ${draft.subject}\n\n${draft.body.replace(/\r\n/g, '\n')}\n\nAttachments checklist (Files are not copied):\n${draft.attachments.length ? draft.attachments.map(name => `[ ] ${name}`).join('\n') : '(none)'}`
}
