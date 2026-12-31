import { afterEach, describe, expect, it } from 'vitest'
import { ANDROID_APP_GROUP_URL, ANDROID_PLAY_TEST_URL, IOS_APP_STORE_URL, MAC_DOWNLOAD_URL, nativeAppForDevice } from './nativeApps'

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0',
  linux: 'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0',
}

const undo: Array<() => void> = []
function set(key: 'userAgent' | 'maxTouchPoints', value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, key)
  Object.defineProperty(navigator, key, { value, configurable: true })
  undo.push(() => {
    if (descriptor) Object.defineProperty(navigator, key, descriptor)
    else delete (navigator as unknown as Record<string, unknown>)[key]
  })
}

afterEach(() => {
  while (undo.length) undo.pop()!()
})

describe('nativeAppForDevice', () => {
  it.each([
    ['an iPhone in Safari', UA.iphone, 0, 'ios'],
    ['an iPhone in another browser', UA.iphoneChrome, 0, 'ios'],
    ['an iPad in desktop browsing mode', UA.macSafari, 5, 'ios'],
    ['Safari on a Mac', UA.macSafari, 0, 'mac'],
    ['Chrome on a Mac', UA.macChrome, 0, 'mac'],
    ['Android', UA.android, 5, 'android'],
    ['Windows', UA.windows, 0, null],
    ['Linux', UA.linux, 0, null],
  ])('offers the right native app on %s', (_name, ua, touch, expected) => {
    set('userAgent', ua)
    set('maxTouchPoints', touch)
    expect(nativeAppForDevice()).toBe(expected)
  })

  it('links the App Store listing, Android closed test and latest Mac release', () => {
    expect(IOS_APP_STORE_URL).toBe('https://apps.apple.com/app/id6843299756')
    expect(ANDROID_APP_GROUP_URL).toBe('https://groups.google.com/g/ciaobot-android-app-testers')
    expect(ANDROID_PLAY_TEST_URL).toBe('https://play.google.com/apps/testing/com.raffaelefarinaro.ciaobot')
    expect(MAC_DOWNLOAD_URL).toBe('https://github.com/raffaelefarinaro/ciaobot/releases/latest')
  })
})
