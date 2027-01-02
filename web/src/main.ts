import { createApp } from 'vue'
import { installI18n } from './i18n'
import { createPinia } from 'pinia'
import { router } from './router'
import App from './App.vue'
import { installViewportPlumbing } from './lib/viewport'
import { installTapHaptics } from './lib/pwaPlatform'
import { listenForInstallPrompt, probeInstalledApp } from './lib/installPrompt'
import { installTheme, restoreAppearanceFromCache } from './lib/appearance'
import { listenForVoiceHandoff } from './lib/voiceHandoff'
import { isQuickEntryPage } from './lib/quickPanelBridge'
import { watchFrontendBuild } from './lib/frontendBuild'
import { safeToRefresh } from './lib/refreshSafety'
import { installQuickChatNavigation } from './composables/useQuickActions'
import { DEFAULT_FONT_SCALE, FONT_SCALE_STORAGE_KEY } from './composables/useFontScale'

// Restore theme, font scale and appearance paint caches from localStorage as early as possible
try {
  installTheme()

  // Applied before Vue mounts so the first paint is already at the user's
  // size. useFontScale owns the key and the default; this only restores.
  const savedFontScale = localStorage.getItem(FONT_SCALE_STORAGE_KEY)
    || String(DEFAULT_FONT_SCALE)
  document.documentElement.style.setProperty('--font-scale', savedFontScale)

  // Last engine appearance, as a paint cache: the engine value overwrites it
  // as soon as it loads. Runs after the theme class so any mode-dependent
  // value picks the right side.
  restoreAppearanceFromCache(document.documentElement)
} catch {
  // Ignore localStorage restrictions
}

const app = createApp(App)
app.use(installI18n)
app.use(createPinia())
app.use(router)
app.mount('#app')

// Register service worker for PWA installability
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

// Chromium fires beforeinstallprompt early and only once, so the listener has
// to exist before any card is mounted.
listenForInstallPrompt()
void probeInstalledApp()
// Ciaobot for Mac opens a chat the New Chat panel started in voice mode, then
// asks for voice mode; it may ask before the chat's panel has mounted.
listenForVoiceHandoff()
if (!isQuickEntryPage()) {
  installQuickChatNavigation(router)
  watchFrontendBuild(safeToRefresh)
}

// iOS viewport / keyboard plumbing (--app-h, .keyboard-open, scroll lock).
installViewportPlumbing()
installTapHaptics()
