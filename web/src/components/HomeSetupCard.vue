<script setup lang="ts">
import { t } from '@/i18n'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { enablePush, isPushEnabled, pushSupported } from '../lib/push'
import { isAndroid, isDesktopClient, isIos, isIpadDesktopMode, isNativeMobileClient, isStandalone, SETUP_CARD_DISMISSED_KEY } from '../lib/pwaPlatform'
import { canPromptInstall, installed, installedAppProbed, installedOnDevice, promptInstall } from '../lib/installPrompt'
import { ANDROID_APP_GROUP_URL, IOS_APP_STORE_URL, MAC_DOWNLOAD_URL, nativeAppForDevice } from '../lib/nativeApps'
import { isLoopbackPage } from '../lib/loopback'
import { errorMessage } from '../lib/errorMessage'
import HomeNoticeWindow from './HomeNoticeWindow.vue'
import { useHomeNoticeWindows } from '../composables/useHomeNoticeWindows'

const noticeWindows = useHomeNoticeWindows()
const SETUP_NOTICE_KEY = 'setup:device'

/** The device-local setup nudge: install, then notifications.
 *
 * A browser tab that was never installed cannot receive push on iOS at all and
 * is easy to forget about on desktop, and Settings' scattered hints only appear
 * once the user goes looking. This is one place, in the order the steps have to
 * happen, and it disappears by itself once both real steps are done.
 */
const dismissed = ref(false)
try {
  dismissed.value = localStorage.getItem(SETUP_CARD_DISMISSED_KEY) === '1'
} catch { /* localStorage blocked: keep showing the card */ }

const standalone = ref(isStandalone())
const pushOn = ref(false)
const pushAvailable = ref(false)
const denied = ref(false)
/** The step currently running, so its own button can show as busy. */
const busy = ref('')
const error = ref('')
/** True once the user acts here: the card must not vanish under the click
 *  that completes it, so the step's "On for this device" confirmation stays
 *  readable. It still auto-hides on the next mount, when both steps were
 *  already done. */
const touched = ref(false)
/** True once the push and install probes settled, one way or the other. Deciding `visible`
 *  before that would flash the card on every Home visit for the users who
 *  already finished setup, and would keep it up forever where push cannot
 *  exist, because `pushOn` could never become true there. */
const probed = ref(false)

/** An iPhone, an iPad or a Mac is pointed at its native app instead of the
 *  web app's install prompt (lib/nativeApps.ts). */
const nativeApp = nativeAppForDevice()
const installDone = computed(() => standalone.value || installed.value || installedOnDevice.value)
/** Installed, but this is still a browser tab: say where the app is instead. */
const installedHint = computed(() => standalone.value || installed.value
  ? t('Installed')
  : t('Installed on this device. Open it from its icon instead of this tab.'))
/** iPhone and iPad notify from the iPhone app, which this card points to, so
 *  a Safari tab there has no notification step of its own. */
const pushStepShown = computed(() => pushAvailable.value && !(nativeApp === 'ios' && !standalone.value))
/** Phone setup is something you do *from* the computer running Ciaobot: a
 *  phone or a remote browser is already the other device. Informational, so
 *  it never counts toward `complete`. */
const showPhoneStep = isLoopbackPage() && !isIos() && !isAndroid() && !isIpadDesktopMode()

/** Both real steps are finished (or cannot be finished here). */
const complete = computed(() => installDone.value && (pushOn.value || !pushStepShown.value || denied.value))
/** The card lingers a moment after the user completes it so the confirmation
 *  is readable, then goes away by itself. */
const finished = ref(false)
let finishTimer: ReturnType<typeof setTimeout> | undefined
watch(() => touched.value && complete.value, done => {
  if (done) finishTimer = setTimeout(() => { finished.value = true }, 2500)
})
onBeforeUnmount(() => clearTimeout(finishTimer))

const inNativeApp = isDesktopClient() || isNativeMobileClient()
const visible = computed(() => {
  // Browser installation and Web Push setup don't apply inside the apps.
  if (inNativeApp) return false
  if (dismissed.value || finished.value) return false
  // Neither install prompts nor push subscriptions exist without a secure
  // origin, so the steps would be instructions for something impossible.
  if (window.isSecureContext !== true) return false
  if (!probed.value) return false
  // A browser without push has no second step to complete, so an installed app
  // there is done, not stuck. Nor is an installed app whose notifications are
  // blocked: nothing in this card can unblock them, and the Settings
  // notifications card still explains how.
  return touched.value || !complete.value
})
watch(visible, shown => noticeWindows.setAvailable('device-setup', shown ? [SETUP_NOTICE_KEY] : []), { immediate: true })
onBeforeUnmount(() => noticeWindows.clearAvailable('device-setup'))

onMounted(async () => {
  pushAvailable.value = pushSupported()
  denied.value = typeof Notification !== 'undefined' && Notification.permission === 'denied'
  // The install answer arrives asynchronously too; deciding before it would
  // show the card and then hide it under the user's finger.
  const installProbe = installedAppProbed()
  try {
    pushOn.value = await isPushEnabled()
  } catch { /* keep the step visible: the user can still try to enable it */ }
  await installProbe
  probed.value = true
})

async function install() {
  touched.value = true
  busy.value = 'install'
  try {
    await promptInstall()
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    busy.value = ''
  }
}

async function enable() {
  touched.value = true
  busy.value = 'notify'
  error.value = ''
  try {
    await enablePush()
    pushOn.value = true
  } catch (e) {
    // The user may have just chosen Block, which only moves `permission` and
    // leaves the Enable button guaranteed to fail again.
    denied.value = typeof Notification !== 'undefined' && Notification.permission === 'denied'
    error.value = errorMessage(e)
  } finally {
    busy.value = ''
  }
}

/** Per browser and origin by construction: there is no server to tell. */
function hide() {
  try {
    localStorage.setItem(SETUP_CARD_DISMISSED_KEY, '1')
  } catch { /* nothing to persist to; still hide it for this session */ }
  dismissed.value = true
}
</script>

<template>
  <section v-if="visible && !noticeWindows.isClosed(SETUP_NOTICE_KEY)" class="home-setup" :aria-label="t('Set up this device')">
    <HomeNoticeWindow :title="t('Set up this device')" :notice-key="SETUP_NOTICE_KEY" :close-label="t('Dismiss setup reminder on this device')" @close="hide">
    <ol class="home-setup-steps">
      <li v-if="nativeApp && !installDone" class="home-setup-step">
        <div class="home-setup-text">
          <span class="home-setup-label">{{ nativeApp === 'ios' ? t('Get the iPhone app') : nativeApp === 'android' ? t('Get Ciaobot for Android') : t('Get Ciaobot for Mac') }}</span>
          <span class="hint">{{ nativeApp === 'ios' ? t('Notifications, widgets and sharing from any app.') : nativeApp === 'android' ? t('Ciaobot for Android is in closed testing before its Google Play release. Join the testers group, then accept the Play test with the same Google account.') : t('Runs the engine for you, lives in the menu bar and sends native notifications.') }}</span>
        </div>
        <a
          class="btn-small btn-primary home-setup-action"
          :href="nativeApp === 'ios' ? IOS_APP_STORE_URL : nativeApp === 'android' ? ANDROID_APP_GROUP_URL : MAC_DOWNLOAD_URL"
          target="_blank"
          rel="noopener noreferrer"
          @click="touched = true"
        >{{ nativeApp === 'ios' ? 'App Store' : nativeApp === 'android' ? t('Join testers group') : t('Download') }}</a>
      </li>
      <li v-else class="home-setup-step" :data-done="installDone">
        <div class="home-setup-text">
          <span class="home-setup-label">{{ t('Install the app') }}</span>
          <span v-if="installDone" class="hint">{{ installedHint }}</span>
          <span v-else-if="!canPromptInstall" class="hint">{{ t('Use your browser\'s Install option in the address bar or menu.') }}</span>
        </div>
        <button
          v-if="!installDone && canPromptInstall"
          class="btn-small btn-primary"
          type="button"
          :disabled="busy === 'install'"
          @click="install"
        >{{ t('Install') }}</button>
        <!-- The browser has no prompt: the row's action is the way to the
             per-platform steps, a real link to Settings and not a dead end. -->
        <RouterLink
          v-else-if="!installDone && !canPromptInstall"
          class="btn-small home-setup-action"
          to="/settings#install-app"
        >{{ t('How to install') }}</RouterLink>
      </li>
      <li v-if="pushStepShown" class="home-setup-step" :data-done="pushOn">
        <div class="home-setup-text">
          <span class="home-setup-label">{{ t('Turn on notifications') }}</span>
          <span v-if="pushOn" class="hint">{{ t('On for this device') }}</span>
          <span v-else-if="denied" class="hint">{{ t('Blocked. Allow notifications for this site in your system settings.') }}</span>
        </div>
        <button
          v-if="!pushOn && !denied"
          class="btn-small btn-primary"
          type="button"
          :disabled="busy === 'notify'"
          @click="enable"
        >{{ t('Enable') }}</button>
      </li>
      <li v-if="showPhoneStep" class="home-setup-step">
        <!-- The pairing steps live on the Devices page, next to the QR code
             they lead to: the row only says what it is and goes there. -->
        <div class="home-setup-text">
          <span class="home-setup-label">{{ t('Use on your phone') }}</span>
          <span class="hint">{{ t('Scan a QR code with the Ciaobot iPhone or Android app.') }}</span>
        </div>
        <RouterLink class="btn-small home-setup-action" to="/settings/devices#other-devices">{{ t('Connect') }}</RouterLink>
      </li>
    </ol>
    <p v-if="error" class="action-result" role="alert">{{ error }}</p>
    </HomeNoticeWindow>
  </section>
</template>

<style scoped>
.home-setup { margin-block: var(--space-3); }
.home-setup-steps {
  list-style: none;
  margin: 0;
  padding: 0;
}
.home-setup-step {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-top: 1px solid var(--border);
}
.home-setup-step:first-child { border-top: 0; padding-top: 0; }
.home-setup-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 14rem;
}
/* A task name, not a heading: one quiet label per row. */
.home-setup-label {
  font-size: var(--text-base);
  font-weight: 600;
  line-height: 1.35;
}
.home-setup-step[data-done="true"] .home-setup-label { color: var(--fg3); }
/* One action slot per row, so the rows' actions share a column. */
.home-setup-step > .btn-small,
.home-setup-action {
  flex: 0 0 auto;
  width: 9.5rem;
  justify-content: center;
}
.home-setup-action { white-space: nowrap; }
@container (max-width: 560px) {
  .home-setup-step > .btn-small,
  .home-setup-step > .home-setup-action {
    width: 100%;
    min-height: var(--touch);
  }
}
</style>
