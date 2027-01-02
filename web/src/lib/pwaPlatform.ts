/**
 * Platform probes shared by the Settings notifications card, the Home setup
 * card and the Settings install guidance, plus the manual install instructions
 * for browsers that never offer a programmatic prompt (Safari, Firefox, iOS).
 *
 * They were local functions in SettingsNotifications.vue; the Home card needs
 * the same answers, and one copy is the only way to keep the surfaces from
 * drifting apart.
 */

/** localStorage key for the Home setup card's Hide action. Per browser and
 *  origin by construction, which is what a device-local decision needs. */
export const SETUP_CARD_DISMISSED_KEY = 'ciao-setup-card-dismissed'

export function isIos(): boolean {
  return /iphone|ipad|ipod/i.test(navigator.userAgent)
}

export function isMacDesktop(): boolean {
  return /macintosh|mac os x/i.test(navigator.userAgent) && !isIos()
}

export function isAndroid(): boolean {
  return /android/i.test(navigator.userAgent)
}

/** Windows, by user agent. The install routes name a platform as well as a
 *  browser, and this is the one desktop platform no other probe asks about. */
export function isWindows(): boolean {
  return /windows/i.test(navigator.userAgent)
}

/** A phone: an iPhone or iPod, or an Android phone (Android tablets drop
 *  "Mobile" from their user agent). The iPhone app's web view says iPhone too.
 *  Settings hides what only a computer can use here: keyboard shortcuts, the
 *  host's start-at-sign-in switch and a pairing QR code the phone itself
 *  would have to scan. iPads keep them: they take hardware keyboards. */
export function isPhone(): boolean {
  return /iphone|ipod/i.test(navigator.userAgent) || /android.*mobile/i.test(navigator.userAgent)
}

/** An iPad in Safari's default desktop browsing mode. It reports a Macintosh
 *  Safari user agent with nothing in the string to say iPad, so it is invisible
 *  to isIos() and indistinguishable to every probe above. The touch points give
 *  it away: no Mac has a touchscreen, so a Macintosh user agent plus touch is
 *  an iPad and nothing else. Narrow on purpose: the probes above are shared, and
 *  a caller asking "is this a Mac" is not asking "is this an iPad pretending". */
export function isIpadDesktopMode(): boolean {
  return isMacDesktop() && navigator.maxTouchPoints > 1
}

/** Any phone or tablet, in a browser or in a Ciaobot app. */
export function isMobileDevice(): boolean {
  return isIos() || isIpadDesktopMode() || isAndroid()
}

/** Microsoft Edge, whose user agent still also says Chrome. */
export function isEdge(): boolean {
  return /edg\//i.test(navigator.userAgent)
}

/** Google Chrome itself, and deliberately nothing else. A dozen browsers run on
 *  Chromium's engine and every one of them keeps "Chrome/" and "Safari/537.36"
 *  in its user agent, so the engine token alone cannot tell Chrome from Brave,
 *  Vivaldi, Edge, Opera or Samsung Internet, which put install somewhere else.
 *  Chrome puts no product token after Safari's, so that is the check: their own
 *  name is appended and the string stops matching. It can only fail closed —
 *  a browser that stops matching gets no highlight and every route stays on the
 *  page — which is why a strict test is the right side to err on. */
export function isGoogleChrome(): boolean {
  return /(?:^| )Chrome\/\d+(?:\.\d+)*(?: Mobile)? Safari\/537\.36$/.test(navigator.userAgent)
}

export function isStandalone(): boolean {
  return (
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

/** The Ciaobot desktop client (Ciaobot for Mac) loads this UI in its own
 *  window and sets `window.__CIAOBOT_DESKTOP__ = true` before the page runs.
 *  It is the installed app and posts native notifications itself, so the
 *  browser install and Web Push guidance does not apply there. Strict: only
 *  the literal `true` counts. Reads `globalThis` (=== `window` in a page) so
 *  the probe also runs under vitest's node environment. */
export function isDesktopClient(): boolean {
  return (globalThis as { __CIAOBOT_DESKTOP__?: unknown }).__CIAOBOT_DESKTOP__ === true
}

/** The Ciaobot iPhone/iPad app loads this UI in its own web view and defines
 *  `window.ciaobotNative` with `platform: 'ios'` before the page runs. Like
 *  the Mac app it is the installed app and notifies natively, so browser
 *  install and Web Push guidance does not apply. Kept apart from
 *  isDesktopClient(), which also turns on Mac-only Settings. */
export function isIosClient(): boolean {
  const native = (globalThis as { ciaobotNative?: { platform?: unknown } }).ciaobotNative
  return native?.platform === 'ios'
}

interface BiometricBridge {
  biometricLogin?: (labelOnly?: boolean) => Promise<string>
  offerBiometrics?: (password: string) => Promise<void>
}

export function biometricBridge(): BiometricBridge | undefined {
  if (!isIosClient()) return
  return (window as Window & { ciaobotNative?: BiometricBridge }).ciaobotNative
}

/** Shared mobile bridge features. Voice and notifications have separate probes. */
export function isNativeMobileClient(): boolean {
  return isIosClient() || !!androidNavigation()
}

/** send: a message left. success: something you asked for happened (confirm,
 *  archive). warning/error: needs you / failed. selection: a button tick.
 *  tap: a notice appeared on screen. */
export type NativeHaptic = 'send' | 'success' | 'warning' | 'selection' | 'error' | 'tap'

/** One gesture often reaches two haptics (an Archive confirm that then
 *  archives, a button whose handler already asked for one). Within this window
 *  the first one wins, so a tap never buzzes twice. */
const HAPTIC_SETTLE_MS = 350
let lastHaptic: { kind: NativeHaptic, at: number } | null = null

/** Ask the native app for a haptic when supported. */
export function nativeHaptic(kind: NativeHaptic): void {
  const native = (globalThis as { ciaobotNative?: { haptic?: (kind: string) => void } }).ciaobotNative
  if (!native?.haptic) return
  const now = Date.now()
  if (lastHaptic && now - lastHaptic.at < HAPTIC_SETTLE_MS
    && (lastHaptic.kind === kind || kind === 'selection' || kind === 'tap')) return
  lastHaptic = { kind, at: now }
  try { native.haptic(kind) } catch { /* the bridge is optional */ }
}

/** Test seam: forget the last haptic so each test starts settled. */
export function resetNativeHapticForTest(): void { lastHaptic = null }

const TAPPABLE = 'button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="tab"], [role="switch"], [role="option"], input[type="checkbox"], input[type="radio"]'

/** In the mobile apps, every button press gets a light selection tick. Handlers
 *  that ask for their own haptic (send, confirm, archive) run first, and the
 *  settle window keeps the tick from doubling them. Opt out with
 *  `data-haptic="none"`. */
export function installTapHaptics(doc: Document = document): void {
  if (!isNativeMobileClient()) return
  doc.addEventListener('click', (event) => {
    const target = (event.target as Element | null)?.closest?.(TAPPABLE)
    if (!target || target.closest('[data-haptic="none"]')) return
    if ((target as HTMLButtonElement).disabled || target.getAttribute('aria-disabled') === 'true') return
    nativeHaptic('selection')
  })
}

/** What the mobile app says about the server this page belongs to, for the
 *  header's server chip. The app sets `window.__ciaobotServer` before the page
 *  runs and fires `ciaobot-native-server` when it changes. */
export interface NativeServer {
  label: string
  monogram: string
  /** #RRGGBB, the server's tile colour. */
  tint: string
  status: 'live' | 'connecting' | 'offline' | 'signedOut'
  /** Chats waiting for you on the app's other servers. */
  othersNeedYou: number
  serverCount: number
}

export const NATIVE_SERVER_EVENT = 'ciaobot-native-server'

const NATIVE_STATUSES = new Set(['live', 'connecting', 'offline', 'signedOut'])

/** The mobile app's server, validated; null outside the app or when malformed. */
export function nativeServer(): NativeServer | null {
  if (!isNativeMobileClient()) return null
  const raw = (globalThis as { __ciaobotServer?: unknown }).__ciaobotServer
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  if (typeof s.label !== 'string' || !s.label.trim()) return null
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
  return {
    label: s.label.slice(0, 48),
    monogram: typeof s.monogram === 'string' && s.monogram ? [...s.monogram][0] : [...s.label][0].toUpperCase(),
    tint: typeof s.tint === 'string' && /^#[0-9a-f]{6}$/i.test(s.tint) ? s.tint : '#FB923C',
    status: typeof s.status === 'string' && NATIVE_STATUSES.has(s.status) ? (s.status as NativeServer['status']) : 'connecting',
    othersNeedYou: count(s.othersNeedYou),
    serverCount: Math.max(1, count(s.serverCount)),
  }
}

export function hasNativeServerSwitcher(): boolean {
  const native = (globalThis as { ciaobotNative?: { switchServer?: unknown } }).ciaobotNative
  return isNativeMobileClient() && typeof native?.switchServer === 'function'
}

export async function nativeServerLabel(): Promise<string> {
  const native = (globalThis as { ciaobotNative?: { serverLabel?: () => Promise<unknown> } }).ciaobotNative
  try {
    const label = await native?.serverLabel?.()
    return typeof label === 'string' ? label.trim() : ''
  } catch {
    return ''
  }
}

/** Ask the mobile app to open its server switcher when supported. */
export function openNativeServerSwitcher(): void {
  const native = (globalThis as { ciaobotNative?: { switchServer?: () => void } }).ciaobotNative
  try { native?.switchServer?.() } catch { /* the bridge is optional */ }
}

/** Stories only: stand in for the Mac app's marker for one render. Production
 *  code never sets it; it lives here so the marker's name has one home. */
export function setDesktopClientForStory(on: boolean): void {
  const g = globalThis as { __CIAOBOT_DESKTOP__?: unknown }
  if (on) g.__CIAOBOT_DESKTOP__ = true
  else delete g.__CIAOBOT_DESKTOP__
}

export function androidNavigation() {
  const native = (globalThis as {
    ciaobotNative?: { platform?: string; setDrawerOpen?: (open: boolean, close?: () => void) => void }
  }).ciaobotNative
  return native?.platform === 'android' ? native : undefined
}

/** Keep the physical edge for Android Back. List actions must yield the same strip. */
export function navigationEnd() {
  return androidNavigation() ? 88 : 24
}
