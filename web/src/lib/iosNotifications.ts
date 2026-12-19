import { isIosClient } from './pwaPlatform'

export type IosNotificationAction = 'status' | 'enable' | 'disable' | 'openSettings'
export type IosNotificationState = 'on' | 'off' | 'notDetermined' | 'denied' | 'unavailable'

/** Older app builds only support managing notifications in iOS Settings. */
export function iosNotificationBridge() {
  const native = (globalThis as {
    ciaobotNative?: { notifications?: (action: IosNotificationAction) => Promise<unknown> }
  }).ciaobotNative
  if (!isIosClient() || typeof native?.notifications !== 'function') return null
  const send = native.notifications.bind(native)
  return async (action: IosNotificationAction): Promise<IosNotificationState> => {
    try {
      const state = await send(action)
      if (state === 'on' || state === 'off' || state === 'denied' || state === 'notDetermined') return state
    } catch { /* The view may have lost access to the selected server. */ }
    return 'unavailable'
  }
}
