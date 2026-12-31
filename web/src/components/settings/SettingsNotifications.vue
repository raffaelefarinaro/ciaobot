<template>
  <div id="settings-notifications" class="card">
    <div class="settings-card-header">
      <p class="section-title">{{ t('Notifications') }}</p>
      <p class="hint">
        {{ desktop
          ? t('Ciaobot for Mac shows a macOS notification when a chat replies.')
          : iosApp
            ? t('Get chat replies, requests for your input and any health alerts enabled on your servers.')
          : androidApp
            ? t('The Ciaobot app notifies you when a chat replies or needs your answer.')
            : t('Ciaobot notifies you when a chat replies and the browser tab is in the background.') }}
        <a
          v-if="!mobileApp"
          class="settings-help-link"
          href="https://www.raffaelefarinaro.com/ciaobot/remote.html#browser"
          target="_blank"
          rel="noopener noreferrer"
        >{{ t('Notifications on other devices need HTTPS: how to set it up') }}</a>
      </p>
    </div>
    <!-- Status as one key/value row: a dot plus words (never colour alone),
         the fix on the line below, and the device action at the row's end. -->
    <div class="notif-rows">
      <div class="notif-row">
        <span class="notif-key">{{ iosBridge ? t('Notifications') : t('Status') }}</span>
        <div class="notif-value" :class="{ 'notif-value--blocked': macBlocked }" role="status">
          <span class="notif-state">
            <span class="notif-dot" :class="`notif-dot--${status.tone}`" aria-hidden="true" />
            {{ status.label }}
          </span>
          <p v-if="macBlocked" class="notif-detail">
            {{ t('In System Settings → Notifications → Ciaobot, turn on Allow Notifications and select Banners or Alerts. Then return here and turn on Chat Notifications.') }}
          </p>
          <p v-else-if="mac && mac.detail" class="notif-detail">{{ mac.detail }}</p>
          <p v-else-if="status.detail" class="notif-detail" v-html="status.detail" />
        </div>
        <span v-if="iosBridge && iosState" class="notif-end">
          <button v-if="iosState === 'denied' || iosState === 'unavailable'"
            type="button" class="btn-secondary btn-small" :disabled="iosBusy"
            @click="iosAction(iosState === 'denied' ? 'openSettings' : 'status')">
            {{ iosState === 'denied' ? t('Open Settings') : t('Retry') }}
          </button>
          <SettingsSwitch v-else :checked="iosState === 'on'" :busy="iosBusy" :disabled="iosBusy"
            :aria-label="t('Notifications')" @toggle="iosAction(iosState === 'on' ? 'disable' : 'enable')" />
        </span>
        <span v-else-if="mac && mac.action === 'toggle'" class="notif-end">
          <SettingsSwitch
            :checked="mac.state === 'on'"
            :busy="macBusy"
            :aria-label="t('Chat notifications')"
            @toggle="macAction"
          />
        </span>
        <span v-else-if="mac && mac.action === 'openSystemSettings'" class="notif-end">
          <button class="btn-secondary btn-small" :disabled="macBusy" @click="macAction">
            {{ t('Open System Settings') }}
          </button>
        </span>
        <span v-if="showToggle" class="notif-end">
          <button
            :class="(!pushEnabledFlag) ? 'btn-primary btn-small' : 'btn-secondary btn-small'"
            @click="togglePush"
            :disabled="pushPending"
          >
            {{ pushPending ? t('Working...') : (pushEnabledFlag ? t('Disable on this device') : t('Enable on this device')) }}
          </button>
        </span>
      </div>
    </div>
    <button v-if="iosState === 'on'" type="button" class="btn-secondary btn-small ios-settings"
      :disabled="iosBusy" @click="iosAction('openSettings')">{{ t('Open Settings') }}</button>
    <!-- Mac without web push: web push in an installed app is the only way a Mac
         gets a Ciaobot notification banner, so offer it as an optional upgrade. -->
    <p v-if="showToggle && isMacDesktop() && !pushEnabledFlag" class="hint notif-note">
      {{ t('Optional: for notifications branded as Ciaobot that open the exact chat, get') }}
      <a :href="MAC_DOWNLOAD_URL" target="_blank" rel="noopener noreferrer">Ciaobot for Mac</a>.
    </p>
    <p v-if="pushError" class="action-result" role="alert">{{ pushError }}</p>
    <p v-if="macError" class="action-result" role="alert">{{ t(macError) }}</p>
  </div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../../lib/api'
import { errorMessage } from '../../lib/errorMessage'
import { currentSubscription, disablePush, enablePush, isPushEnabled, pushSupported } from '../../lib/push'
import {
  MAC_APP_SETTINGS_CHANGED,
  hasMacAppSettings,
  readMacAppSettings,
  requestMacNotificationAction,
  type MacNotificationSettings,
} from '../../lib/macAppSettings'
import SettingsSwitch from './SettingsSwitch.vue'
import { isDesktopClient, isIos, isIosClient, isMacDesktop, isNativeMobileClient, isStandalone } from '../../lib/pwaPlatform'
import { iosNotificationBridge, type IosNotificationAction, type IosNotificationState } from '../../lib/iosNotifications'
import { IOS_APP_STORE_URL, MAC_DOWNLOAD_URL } from '../../lib/nativeApps'

/** Ciaobot for Mac sends its own native notifications, so no Web Push state
 *  or enable control applies inside it. */
const desktop = isDesktopClient()
/** The iOS app delivers its own notifications too; WKWebView has no Web Push. */
const iosApp = isIosClient()
const mobileApp = isNativeMobileClient()
const androidApp = mobileApp && !iosApp
const iosBridge = iosApp && !desktop ? iosNotificationBridge() : null
const iosState = ref<IosNotificationState | null>(null)
const iosBusy = ref(false)
let iosSeq = 0
let iosRefreshPending = false

async function iosAction(action: IosNotificationAction) {
  if (!iosBridge || iosBusy.value) return
  const ticket = ++iosSeq
  iosBusy.value = action !== 'status'
  const state = await iosBridge(action)
  if (ticket !== iosSeq) return
  iosState.value = state
  iosBusy.value = false
  if (iosRefreshPending) {
    iosRefreshPending = false
    void iosAction('status')
  }
}

function refreshIos() {
  if (document.visibilityState !== 'visible') return
  // Returning from Settings can race the openSettings reply.
  if (iosBusy.value) iosRefreshPending = true
  else void iosAction('status')
}
const pushSupportedFlag = ref(false)
const pushEnabledFlag = ref(false)
const pushPending = ref(false)
const pushError = ref('')
const permissionDenied = ref(false)
const needsIosInstall = ref(false)

/** The Mac app's own notification state.
 *  Null when the app has no bridge (an older Mac app): the static text
 *  below stays. */
const mac = ref<MacNotificationSettings | null>(null)
const macBlocked = computed(() => mac.value?.action === 'openSystemSettings')
const macBusy = ref(false)
const macError = ref('')
const MAC_REFUSED = 'Ciaobot for Mac did not change notifications. Try again.'

// Each read or action takes a ticket; only the latest ticket may write, so an
// older reply that lands late cannot overwrite a newer snapshot.
let macSeq = 0

async function refreshMac() {
  const ticket = ++macSeq
  const snapshot = await readMacAppSettings()
  if (ticket !== macSeq) return
  // No usable snapshot (bridge gone, refused, malformed): the last state is not
  // trustworthy any more, so drop back to the static text.
  mac.value = snapshot?.notifications ?? null
  if (snapshot?.notifications) macError.value = ''
}

async function macAction() {
  if (macBusy.value) return
  macBusy.value = true
  macError.value = ''
  try {
    const ticket = ++macSeq
    const snapshot = await requestMacNotificationAction()
    if (ticket !== macSeq) return
    if (snapshot?.notifications) mac.value = snapshot.notifications
    else macError.value = MAC_REFUSED
  } finally {
    macBusy.value = false
  }
}

function onVisible() {
  if (document.visibilityState === 'visible') void refreshMac()
}
onBeforeUnmount(() => {
  iosSeq++
  window.removeEventListener('focus', refreshIos)
  document.removeEventListener('visibilitychange', refreshIos)
  window.removeEventListener(MAC_APP_SETTINGS_CHANGED, refreshMac)
  document.removeEventListener('visibilitychange', onVisible)
})

const showToggle = computed(
  () => !desktop && !mobileApp && !needsIosInstall.value && !permissionDenied.value && pushSupportedFlag.value,
)

type Tone = 'ok' | 'warn' | 'off'
function macTone(m: MacNotificationSettings): Tone {
  if (m.state === 'on' && m.ready) return 'ok'
  if (m.state === 'denied' || m.state === 'deliveryOff' || m.state === 'unavailable') return 'warn'
  return 'off'
}
// Static strings only (no user data), so v-html is safe for the arrows/strong.
const status = computed<{ label: string; tone: Tone; detail: string }>(() => {
  if (mac.value) {
    const m = mac.value
    if (m.state === 'deliveryOff') return { label: t('Notification delivery is off in macOS'), tone: 'warn', detail: '' }
    if (m.state === 'denied') return { label: t('Notifications are blocked by macOS'), tone: 'warn', detail: '' }
    return { label: m.title, tone: macTone(m), detail: '' }
  }
  if (desktop) {
    return {
      label: t('Handled by the Mac app'),
      tone: 'off',
      detail: t('Ciaobot for Mac sends notifications itself. Turn them on or off in System Settings → Notifications → Ciaobot.'),
    }
  }
  if (iosBridge) {
    switch (iosState.value) {
      case null: return { label: t('Checking…'), tone: 'off', detail: '' }
      case 'denied': return { label: t('Blocked by the system'), tone: 'warn', detail: '' }
      case 'unavailable': return { label: t('Unavailable'), tone: 'warn', detail: '' }
      case 'on': return { label: t('On for this device'), tone: 'ok', detail: '' }
      default: return { label: t('Off on this device'), tone: 'off', detail: '' }
    }
  }
  if (androidApp) {
    return {
      label: t('Handled by the Android app'),
      tone: 'off',
      detail: t('Ciaobot for Android sends notifications itself. Manage them from Servers in the app or in Android Settings → Apps → Ciaobot → Notifications.'),
    }
  }
  if (iosApp) {
    return {
      label: t('Handled by the iPhone app'),
      tone: 'off',
      detail: t('The Ciaobot app sends notifications itself. Turn them on or off in Settings → Notifications → Ciaobot on this device.'),
    }
  }
  if (needsIosInstall.value) {
    return {
      label: t('Needs the iPhone app'),
      tone: 'warn',
      detail: t('On iPhone and iPad, notifications come from the {app}.').replace('{app}', `<a href="${IOS_APP_STORE_URL}" target="_blank" rel="noopener noreferrer">${t('Ciaobot iPhone app')}</a>`),
    }
  }
  if (permissionDenied.value) {
    return {
      label: t('Blocked by the system'),
      tone: 'warn',
      detail: t('Turn them on in System Settings → Notifications → Ciaobot (or in your browser’s site settings).'),
    }
  }
  if (!pushSupportedFlag.value) {
    return {
      label: t('Not available in this browser'),
      tone: 'off',
      detail: isMacDesktop()
        ? t('On a Mac, {app} sends notifications itself.').replace('{app}', `<a href="${MAC_DOWNLOAD_URL}" target="_blank" rel="noopener noreferrer">Ciaobot for Mac</a>`)
        : '',
    }
  }
  if (pushEnabledFlag.value) return { label: t('On for this device'), tone: 'ok', detail: '' }
  return { label: t('Off on this device'), tone: 'off', detail: '' }
})

onMounted(async () => {
  if (desktop) {
    if (hasMacAppSettings()) {
      window.addEventListener(MAC_APP_SETTINGS_CHANGED, refreshMac)
      document.addEventListener('visibilitychange', onVisible)
      await refreshMac()
    }
    return
  }
  if (mobileApp) {
    if (iosBridge) {
      window.addEventListener('focus', refreshIos)
      document.addEventListener('visibilitychange', refreshIos)
      await iosAction('status')
    }
    return
  }
  pushSupportedFlag.value = pushSupported()
  if (isIos() && !isStandalone()) {
    needsIosInstall.value = true
  }
  if (typeof Notification !== 'undefined' && Notification.permission === 'denied') {
    permissionDenied.value = true
  }
  if (pushSupportedFlag.value) {
    pushEnabledFlag.value = await isPushEnabled()
    // Self-heal: if the browser thinks it has a subscription but the server
    // forgot it (state file moved, fresh deploy), silently re-register so
    // pushes actually arrive without making the user click anything.
    if (pushEnabledFlag.value && Notification.permission === 'granted') {
      try {
        const sub = await currentSubscription()
        if (sub) {
          const r = await api.get<{ registered: boolean }>(
            `/api/push/subscription?endpoint=${encodeURIComponent(sub.endpoint)}`
          )
          if (!r.registered) {
            await api.post('/api/push/subscribe', { subscription: sub.toJSON() })
          }
        }
      } catch { /* best-effort */ }
    }
  }
})

async function togglePush() {
  pushPending.value = true
  pushError.value = ''
  try {
    if (pushEnabledFlag.value) {
      await disablePush()
      pushEnabledFlag.value = false
    } else {
      await enablePush()
      pushEnabledFlag.value = true
    }
  } catch (e) {
    pushError.value = errorMessage(e)
  } finally {
    pushPending.value = false
  }
}

</script>


<style scoped>
.notif-rows { border-top: 1px solid var(--border); }
.notif-row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
  min-height: var(--touch);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm);
}
.notif-key { width: 116px; flex: none; color: var(--fg3); line-height: 1.5; }
.notif-value { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.notif-state {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--fg);
  font-weight: 600;
  line-height: 1.5;
}
.notif-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--fg3); }
.notif-dot--ok { background: var(--success); }
.notif-dot--warn { background: var(--warning); }
.notif-value--blocked .notif-state {
  align-self: flex-start;
  background: color-mix(in srgb, var(--warning) 14%, transparent);
  border-radius: var(--radius-sm);
  padding-inline: var(--space-2);
}
.notif-detail { margin: 0; color: var(--fg3); line-height: 1.5; max-width: 72ch; }
.notif-end { flex: none; margin-left: auto; }
.ios-settings { align-self: flex-start; min-height: var(--touch); }
.notif-note { margin: 0; color: var(--fg3); font-size: var(--text-sm); max-width: 72ch; }
@media (max-width: 600px) {
  .notif-row { flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
  .notif-key { width: auto; }
  .notif-value { flex-basis: 100%; order: 3; }
}
.action-result {
  font-size: var(--text-sm);
  color: var(--fg2);
  padding: 4px 0;
}
</style>
