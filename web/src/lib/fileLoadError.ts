import { t } from '../i18n'

/** Human message for a failed workspace file/image load. `limit` is the size cap shown for 413. */
export function fileLoadErrorMessage(status: number, limit = '2 MB'): string {
  if (status === 404) return t('File not found.')
  if (status === 403) return t('Forbidden — path is outside the workspace.')
  if (status === 413) return t('File is too large to preview (>{limit}).').replace('{limit}', limit)
  // Both file viewers compare this one, so they translate it when they show it.
  if (status === 415) return 'Unsupported file type.'
  return t('Failed to load file (HTTP {status}).').replace('{status}', String(status))
}

/** Message for an <img> that failed: fetches `url` once to learn why. Never throws. */
export async function imageLoadErrorMessage(url: string): Promise<string> {
  let resp: Response
  try {
    resp = await fetch(url, { credentials: 'same-origin' })
  } catch {
    return t('Could not load this image.')
  }
  if (resp.ok) return t('This image could not be displayed (unsupported or damaged file).')
  return fileLoadErrorMessage(resp.status, '15 MB')
}

export function workspaceFileDisplayUrl(path: string, large = false): string {
  return `/api/workspace-file?path=${encodeURIComponent(path)}&display=${large ? 'large' : 'normal'}`
}

export function workspaceFileOverridePath(response: Response): string {
  if (response.status !== 413) return ''
  try {
    const path = decodeURIComponent(response.headers?.get('X-Ciao-Display-Path') ?? '')
    return path.startsWith('/') ? path : ''
  } catch {
    return ''
  }
}
