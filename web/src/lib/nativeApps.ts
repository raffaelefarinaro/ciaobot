import { isIos, isIpadDesktopMode, isMacDesktop } from './pwaPlatform'

/** The Ciaobot iPhone app on the App Store. */
export const IOS_APP_STORE_URL = 'https://apps.apple.com/app/id6843299756'
/** The latest Ciaobot for Mac release, where its DMG is attached. */
export const MAC_DOWNLOAD_URL = 'https://github.com/raffaelefarinaro/ciaobot/releases/latest'
/** The guide to an HTTPS address with Tailscale Serve, the one the iPhone app needs. */
export const REMOTE_GUIDE_URL = 'https://www.raffaelefarinaro.com/ciaobot/remote.html'

/** The native app a browser on this device should get instead of installing
 *  the web app: the iPhone app on an iPhone or iPad (including an iPad in its
 *  desktop browsing mode, which reports a Mac), Ciaobot for Mac on a Mac, and
 *  none elsewhere, where installing the web app remains the way. */
export function nativeAppForDevice(): 'ios' | 'mac' | null {
  if (isIos() || isIpadDesktopMode()) return 'ios'
  if (isMacDesktop()) return 'mac'
  return null
}
