import { t } from '../i18n'

// Only the Mac window connected to its own engine can return a host path.
// The selection is a draft. Each caller still runs the normal host checks.
type PickerWindow = Window & {
  webkit?: { messageHandlers?: { ciaobotFolderPicker?: { postMessage(body: { op: 'pick' }): Promise<unknown> } } }
}

function picker() {
  if (typeof window === 'undefined' || window.top !== window) return
  const bridge = (window as PickerWindow).webkit?.messageHandlers?.ciaobotFolderPicker
  if (typeof bridge?.postMessage === 'function') return bridge
}

export function hasNativeFolderPicker() {
  return !!picker()
}

export async function pickNativeFolder(): Promise<string | null> {
  const bridge = picker()
  if (!bridge) throw new Error(t('Folder picker unavailable'))
  const path = await bridge.postMessage({ op: 'pick' })
  if (path === null) return null
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0') || path.trim() !== path) {
    throw new Error(t('Invalid folder selection'))
  }
  return path
}
