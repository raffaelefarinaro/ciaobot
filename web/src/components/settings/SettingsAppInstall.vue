<template>
  <div v-if="nativeApp === 'ios'" id="install-app" class="card">
    <div class="settings-card-header">
      <h2 class="section-title">{{ t('Get the iPhone app') }}</h2>
      <p class="hint">{{ t('Notifications, widgets and sharing from any app. Pair it with the QR code in Settings, Devices on the computer running Ciaobot.') }}</p>
    </div>
    <a class="btn-primary btn-small install-native-link" :href="IOS_APP_STORE_URL" target="_blank" rel="noopener noreferrer">{{ t('Download on the App Store') }}</a>
  </div>

  <div v-else-if="nativeApp === 'android'" id="install-app" class="card">
    <div class="settings-card-header">
      <h2 class="section-title">{{ t('Get Ciaobot for Android') }}</h2>
      <p class="hint">{{ t('Ciaobot for Android is in closed testing before its Google Play release. Join the testers group, then accept the Play test with the same Google account.') }}</p>
    </div>
    <div class="install-android-actions">
      <a class="btn-primary btn-small install-native-link" :href="ANDROID_APP_GROUP_URL" target="_blank" rel="noopener noreferrer">{{ t('Join testers group') }}</a>
      <a class="btn-secondary btn-small install-native-link" :href="ANDROID_PLAY_TEST_URL" target="_blank" rel="noopener noreferrer">{{ t('Accept Play test') }}</a>
    </div>
  </div>

  <div v-else-if="nativeApp === 'mac'" id="install-app" class="card">
    <div class="settings-card-header">
      <h2 class="section-title">{{ t('Get Ciaobot for Mac') }}</h2>
      <p class="hint">{{ t('Runs the engine for you, lives in the menu bar and sends native notifications.') }}</p>
    </div>
    <a class="btn-primary btn-small install-native-link" :href="MAC_DOWNLOAD_URL" target="_blank" rel="noopener noreferrer">{{ t('Download for Mac') }}</a>
  </div>

  <div v-else id="install-app" class="card">
    <div class="settings-card-header">
      <h2 class="section-title">{{ t('Use Ciaobot as an app') }}</h2>
      <p class="hint">
        {{ t('Ciaobot is a web app: this browser tab already reaches the engine on your host, and installing is optional. It adds an icon and a window of its own at this same address, and changes nothing else about how Ciaobot behaves. The engine on your host does the work and has to stay running — the app is the front end, not a copy of your chats.') }}
        <a class="set-link settings-help-link install-link" :href="REMOTE_GUIDE_URL" target="_blank" rel="noopener noreferrer">
          {{ t('Reach Ciaobot over HTTPS from another device') }}
        </a>
      </p>
    </div>
    <div class="install-rows">
      <div class="install-row">
        <span class="install-key">{{ t('This window') }}</span>
        <span class="install-value">
          <span class="install-state">{{ standalone ? t('Running as the installed app') : t('A browser tab') }}</span>
          <span class="install-detail">{{ standaloneDetail }}</span>
        </span>
      </div>
      <div class="install-row">
        <span class="install-key">{{ t('This address') }}</span>
        <span class="install-value">
          <span class="install-state">{{ t(originState) }}</span>
          <span class="install-detail">{{ t(originDetail) }}</span>
        </span>
      </div>
    </div>
    <details class="install-platforms" :open="expandSteps || undefined">
      <summary class="install-summary">{{ t('Steps for every platform') }}</summary>
      <ul class="install-routes">
        <li
          v-for="route in INSTALL_ROUTES"
          :key="route.id"
          class="install-route"
          :data-current="route.id === currentRoute"
        >
          <h3 class="install-route-name">
            {{ t(route.name) }}
            <span v-if="route.id === currentRoute" class="set-tag">{{ t('Your browser') }}</span>
          </h3>
          <p class="install-route-steps">{{ t(route.steps) }}</p>
          <a class="set-link set-link--quiet settings-help-link install-link" :href="route.helpUrl" target="_blank" rel="noopener noreferrer">
            {{ t(route.helpLabel) }}
          </a>
        </li>
      </ul>
    </details>
  </div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed } from 'vue'
import { installedOnDevice } from '../../lib/installPrompt'
import { isLoopbackPage } from '../../lib/loopback'
import { ANDROID_APP_GROUP_URL, ANDROID_PLAY_TEST_URL, IOS_APP_STORE_URL, MAC_DOWNLOAD_URL, REMOTE_GUIDE_URL, nativeAppForDevice } from '../../lib/nativeApps'
import { isAndroid, isEdge, isGoogleChrome, isStandalone, isWindows } from '../../lib/pwaPlatform'

/** An iPhone or an iPad gets the iPhone app instead of Add to Home Screen, and
 *  a Mac gets Ciaobot for Mac instead of the browser's install prompt. */
const nativeApp = nativeAppForDevice()

interface InstallRoute {
  id: string
  name: string
  steps: string
  helpUrl: string
  helpLabel: string
}

/** One row per route a user can install by, with the vendor's own illustrated
 *  page linked from it. Every row ships on every device: the reader is often
 *  setting up the other one from here. A Mac and an iPhone or iPad get the
 *  native app rather than the web app, so their rows link to it. */
const INSTALL_ROUTES: InstallRoute[] = [
  {
    id: 'mac-app',
    name: 'Mac',
    steps: 'Get Ciaobot for Mac. It runs the engine for you, lives in the menu bar and sends native notifications.',
    helpUrl: MAC_DOWNLOAD_URL,
    helpLabel: 'Download Ciaobot for Mac',
  },
  {
    id: 'chrome-desktop',
    name: 'Chrome on Windows',
    steps: 'Use Install in the address bar, or the menu: Cast, save, and share, then "Install page as app".',
    helpUrl: 'https://support.google.com/chrome/answer/9658361?hl=en&co=GENIE.Platform%3DDesktop',
    helpLabel: 'Google: install a website as an app in Chrome',
  },
  {
    id: 'edge-windows',
    name: 'Edge on Windows',
    steps: 'Use the install icon in the address bar, or the menu: Apps, then "Install this site as an app". The menu wording moves between builds.',
    helpUrl: 'https://support.microsoft.com/en-us/edge/install-manage-or-uninstall-apps-in-microsoft-edge',
    helpLabel: 'Microsoft: install, manage or uninstall apps in Edge',
  },
  {
    id: 'ios-app',
    name: 'iPhone or iPad',
    steps: 'Get the Ciaobot iPhone app, then scan the QR code in Settings, Devices on the computer running Ciaobot.',
    helpUrl: IOS_APP_STORE_URL,
    helpLabel: 'Ciaobot on the App Store',
  },
  {
    id: 'android-app',
    name: 'Android app',
    steps: 'Join the Ciaobot Android testers group and accept the Google Play test with the same Google account. Ciaobot for Android is in closed testing before its Google Play release.',
    helpUrl: ANDROID_APP_GROUP_URL,
    helpLabel: 'Join testers group',
  },
  {
    id: 'chrome-android',
    name: 'Chrome on Android',
    steps: 'Open the browser menu and choose Install or "Add to Home screen", then follow the prompt.',
    helpUrl: 'https://support.google.com/chrome/answer/9658361?hl=en&co=GENIE.Platform%3DAndroid',
    helpLabel: 'Google: install a website as an app in Chrome for Android',
  },
]

/** Which of the routes this browser is actually on, or null when it is not on
 *  any of them. Only the web-app card shows the routes, so a Mac, an iPhone or
 *  an iPad never reaches here. A badge names a browser and an OS, so it has to
 *  hold for both: Firefox on Android is not Chrome on Android, Chrome on Linux
 *  is not Chrome on Windows, and another Chromium browser is not Chrome. Those
 *  readers get no badge rather than a wrong one, which is why this checks the
 *  platform first and the brand second. A highlight, never a filter: the
 *  other rows stay exactly as they are. */
function currentInstallRoute(): string | null {
  if (isAndroid()) return isGoogleChrome() ? 'chrome-android' : null
  if (isWindows()) {
    if (isEdge()) return 'edge-windows'
    return isGoogleChrome() ? 'chrome-desktop' : null
  }
  return null
}

const currentRoute = currentInstallRoute()

/** Opens the platform steps when the Home setup card linked here. */
defineProps<{ expandSteps?: boolean }>()

/** About this window, plus the one device fact a tab can learn: Chromium
 *  reports an installed app to its own origin. Elsewhere a tab cannot see it,
 *  and must never claim that it is installed. */
const standalone = isStandalone()
const standaloneDetail = computed(() => {
  if (standalone) return t('Only this window can tell. Another tab, or another device, may still be the browser.')
  if (installedOnDevice.value) return t('The app is installed on this device too. Open it from its icon for its own window.')
  return t('Everything already works here. Installing is what adds the icon and the separate window.')
})

/** Browsers only install the app, and only allow push, on a secure origin:
 *  HTTPS, or the host's own localhost. Plain HTTP on a LAN address is neither,
 *  so the warning names that instead of offering steps that cannot work. A
 *  secure origin is the address meeting its half of the deal, never a claim
 *  about this browser: which browsers can install from a secure address, and
 *  which version of them, is not something a page can read, and browsers that
 *  cannot are the ones most likely to be reading this. */
const secureOrigin = window.isSecureContext === true
const loopback = isLoopbackPage()
const originState = secureOrigin
  ? loopback ? 'Secure: the host’s own localhost' : 'Secure: HTTPS'
  : 'Plain HTTP on the network'
const originDetail = secureOrigin
  ? 'The address a browser needs before it will offer installing or notifications. Whether this browser can install the app here, and where that option lives, depends on the browser and its version.'
  : 'A browser only installs over HTTPS or on the host’s own localhost, so installing is not offered here and notifications cannot arrive.'
</script>

<!-- The card scaffolding (`.card`, `.section-title`, `.settings-card-header`,
     `.set-link`, `.set-tag`) lives in the sheet SettingsView also loads, which
     is what keeps this panel looking like the rest of Settings. -->

<style scoped>
/* Two permanent facts about the reader's own window and address, in the same
   key/value row shape the notifications card uses for its status. */
.install-rows { border-top: 1px solid var(--border); }
.install-row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
  min-height: var(--touch);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm);
}
.install-key {
  width: 116px;
  flex: none;
  color: var(--fg3);
  line-height: 1.5;
}
.install-value {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.install-state {
  color: var(--fg);
  font-weight: 600;
  line-height: 1.5;
}
.install-detail {
  color: var(--fg3);
  line-height: 1.5;
  max-width: 72ch;
}

/* The per-platform steps are the long tail of the card, so they open on demand.
   A native disclosure, drawn like the provider card's: a summary is a real
   button for keyboard and touch, with the chevron the other settings
   disclosures use. */
.install-platforms { margin-top: var(--space-3); }
.install-summary {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  color: var(--fg2);
  font-size: var(--text-sm);
  cursor: pointer;
  list-style: none;
}
.install-summary::-webkit-details-marker { display: none; }
.install-summary::before {
  content: '';
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  margin: 0 2px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 120ms var(--ease);
}
.install-platforms[open] > .install-summary::before { transform: rotate(45deg); }
@media (prefers-reduced-motion: reduce) {
  .install-summary::before { transition: none; }
}
/* `summary` is not in the global focus rule's :where() list, so the ring this
   control needs is stated here rather than assumed. */
.install-summary:hover { color: var(--fg); }
.install-summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.install-routes {
  list-style: none;
  margin: 0;
  padding: 0;
  border-top: 1px solid var(--border);
}
.install-route {
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
}
.install-route-name {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  color: var(--fg);
  font-family: var(--font);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.4;
}
.install-route[data-current="true"] .install-route-name { font-weight: 650; }
.install-route-steps {
  margin: 2px 0 0;
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.5;
  max-width: 76ch;
}
/* Every link here is a sentence, not a button: `.settings-help-link` supplies
   the 44px hit area, and this lifts `.set-link`'s nowrap so a long label wraps
   instead of forcing the card sideways on a phone. */
.install-link {
  white-space: normal;
  max-width: 100%;
  overflow-wrap: anywhere;
}
/* The native app's download: the card's one action, under its copy. */
.install-native-link { margin-top: var(--space-1); }
.install-android-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }

/* A pane can be narrow while the window is wide (an expanded sidebar, page
   zoom), so this follows the pane the way the shared settings sheet does
   rather than the viewport. */
@container (max-width: 720px) {
  .install-row { flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
  .install-key { width: auto; }
  .install-value { flex-basis: 100%; order: 3; }
}
</style>
