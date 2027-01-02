<template>
  <div v-if="visible" id="settings-mac-management" class="card mac-management">
    <div class="settings-card-header settings-card-header--split">
      <div>
        <p class="section-title">{{ t('Mac remote administration') }}</p>
        <p class="hint">{{ t('Manage sleep prevention, Start at Sign-In and updates on this Mac.') }}</p>
      </div>
    </div>

    <div v-if="loadError && !state" class="action-row">
      <p role="alert" class="hint hint--warn">{{ loadError }}</p>
      <button class="btn-small" type="button" :disabled="loading" @click="refresh()">{{ t('Retry') }}</button>
    </div>

    <template v-if="state">
      <p v-if="!state.available" class="hint" role="status">
        {{ t('Ciaobot for Mac is not connected to this server. Open Ciaobot on the Mac to manage it from here.') }}
      </p>
      <div v-else-if="native" class="mac-management-rows">
        <div v-if="native.keepAwake !== null" class="mac-management-row">
          <div>
            <h3 class="section-title">{{ t('Keep this Mac awake') }}</h3>
            <p id="mac-remote-awake-detail" class="hint">{{ t('Prevents idle sleep while Ciaobot runs, even on battery. The display can still turn off. Closing the lid or choosing Sleep still works as usual.') }}</p>
          </div>
          <SettingsSwitch
            :aria-label="t('Keep this Mac awake')"
            aria-describedby="mac-remote-awake-detail"
            :checked="native.keepAwake"
            :disabled="busy"
            :busy="posting && pendingActionName === 'setKeepAwake'"
            @toggle="writeKeepAwake"
          />
        </div>

        <div v-if="native.startAtSignIn" class="mac-management-row">
          <div>
            <h3 class="section-title">{{ t('Start at sign-in') }}</h3>
            <p id="mac-remote-login-detail" class="hint">{{ loginDetail }}</p>
          </div>
          <SettingsSwitch
            v-if="native.startAtSignIn.enabled !== null"
            :aria-label="t('Start at sign-in')"
            aria-describedby="mac-remote-login-detail"
            :checked="native.startAtSignIn.enabled"
            :disabled="busy"
            :busy="posting && pendingActionName === 'setStartAtSignIn'"
            @toggle="writeLogin(!native.startAtSignIn.enabled)"
          />
          <button
            v-else-if="typeof native.startAtSignIn.retry === 'boolean'"
            class="btn-small"
            type="button"
            :disabled="busy"
            @click="writeLogin(native.startAtSignIn.retry)"
          >
            {{ native.startAtSignIn.retry ? t('Set up sign-in') : t('Try turning off again') }}
          </button>
        </div>

        <div v-if="native.updates" class="mac-management-updates">
          <div class="mac-management-row mac-management-updates-row">
            <span class="mac-management-value">
              <span class="mac-management-key">Ciaobot for Mac</span>
              <span class="mac-management-state">
                <span class="mac-management-dot" :class="`mac-management-dot--${updateTone}`" aria-hidden="true" />
                {{ updateStatusLabel }}
              </span>
              <span v-if="updateStatusDetail" id="mac-remote-updates-reason" class="hint hint--compact">{{ updateStatusDetail }}</span>
            </span>
            <button
              type="button"
              class="btn-secondary btn-small"
              :disabled="!native.updates.canCheck || busy"
              :aria-describedby="native.updates.available ? undefined : 'mac-remote-updates-reason'"
              @click="checkForUpdates"
            >
              {{ t('Check for Updates…') }}
            </button>
          </div>
          <div class="mac-management-row mac-management-updates-row">
            <span class="mac-management-key">{{ t('Install Updates Automatically') }}</span>
            <span class="mac-management-value mac-management-switch">
              <SettingsSwitch
                :checked="native.updates.automatic"
                :disabled="!native.updates.available || busy"
                :busy="posting && pendingActionName === 'setAutomaticUpdates'"
                :aria-label="t('Install Updates Automatically')"
                :aria-describedby="native.updates.available ? undefined : 'mac-remote-updates-reason'"
                @toggle="writeAutomatic(!native.updates.automatic)"
              />
            </span>
          </div>
          <p v-if="native.updates.available" class="hint hint--compact mac-management-host-hint">
            {{ t('Update checks open in Ciaobot for Mac on this Mac. Choose Install and Relaunch there when Sparkle offers an update.') }}
          </p>
        </div>

        <p v-if="!hasAnyControl" class="hint">{{ t('This setting is unavailable in this version of the Mac app.') }}</p>
      </div>

      <p v-if="pendingAction" class="hint mac-management-status" role="status">{{ t('Waiting for Ciaobot for Mac…') }}</p>
      <p v-if="hostPrompt" class="hint mac-management-status" role="status">{{ hostPrompt }}</p>
      <p v-if="actionError" class="action-result --error" role="alert">{{ actionError }}</p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../../lib/api'
import { t } from '../../i18n'
import SettingsSwitch from './SettingsSwitch.vue'

interface MacLoginState {
  enabled: boolean | null
  detail: string
  retry: boolean | null
}

interface MacUpdateState {
  available: boolean
  automatic: boolean
  canCheck: boolean
  reason: string
}

interface MacNativeState {
  keepAwake: boolean | null
  startAtSignIn: MacLoginState | null
  updates: MacUpdateState | null
}

interface MacPending {
  id: string
  action: string
  on: boolean | null
  since: string
}

interface MacLastAction {
  id: string
  action: string
  ok: boolean
  code: 'ok' | 'failed' | 'timeout' | 'disconnected'
  detail: string
  hostPrompt: string
  at: string
}

interface MacManagementResponse {
  v: 1
  host: 'mac_os' | 'other'
  available: boolean
  reason: '' | 'not_mac_host' | 'mac_app_not_connected'
  native: MacNativeState | null
  lastSeen: string | null
  pending: MacPending | null
  lastAction: MacLastAction | null
}

type ActionBody =
  | { action: 'setKeepAwake' | 'setStartAtSignIn' | 'setAutomaticUpdates'; on: boolean }
  | { action: 'checkForUpdates' }

const visible = ref(false)
const loading = ref(false)
const state = ref<MacManagementResponse | null>(null)
const loadError = ref('')
const requestError = ref('')
const posting = ref(false)
const pendingActionName = ref<ActionBody['action'] | null>(null)

const SETTING_REFUSED = 'The Mac app did not change this setting. Try again.'
const CHECK_REFUSED = 'Ciaobot for Mac did not start a check. Try again.'
let seq = 0
let refreshTimer: ReturnType<typeof setTimeout> | undefined
let unmounted = false

const native = computed(() => state.value?.native ?? null)
const pendingAction = computed(() => state.value?.pending ?? null)
const busy = computed(() => posting.value || pendingAction.value !== null)
const hasAnyControl = computed(() => {
  const n = native.value
  return !!n && (n.keepAwake !== null || n.startAtSignIn !== null || n.updates !== null)
})

const loginDetail = computed(() => {
  const login = native.value?.startAtSignIn
  if (!login) return ''
  if (login.detail) return login.detail
  if (login.enabled !== null || login.retry !== null) return t('Open Ciaobot when you log in to macOS.')
  return t('This setting is unavailable in this version of the Mac app.')
})

const updateTone = computed<'ok' | 'warn' | 'off'>(() => {
  const updates = native.value?.updates
  if (!updates || !updates.available) return 'warn'
  return updates.automatic ? 'ok' : 'off'
})

const updateStatusLabel = computed(() => {
  const updates = native.value?.updates
  if (!updates) return ''
  if (!updates.available) return t('Updates are unavailable')
  if (!updates.canCheck) return t('Checking for updates')
  return updates.automatic ? t('Installs updates automatically') : t('Asks before installing updates')
})

const updateStatusDetail = computed(() => {
  const updates = native.value?.updates
  if (!updates) return ''
  return updates.available ? '' : updates.reason
})

const actionError = computed(() => {
  if (requestError.value) return requestError.value
  const last = state.value?.lastAction
  if (!last || last.ok) return ''
  if (last.code === 'timeout') return t('Ciaobot for Mac did not respond in time. Try again.')
  if (last.code === 'disconnected') return t('Ciaobot for Mac disconnected before answering. Try again.')
  if (last.detail) return last.detail
  return last.action === 'checkForUpdates'
    ? t('Ciaobot for Mac did not start a check. Try again.')
    : t('The Mac app did not change this setting. Try again.')
})

const hostPrompt = computed(() => {
  const last = state.value?.lastAction
  return last?.ok ? last.hostPrompt : ''
})

function schedule(delay: number): void {
  if (unmounted) return
  if (refreshTimer !== undefined) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    void refresh()
  }, delay)
}

async function refresh(): Promise<void> {
  if (unmounted) return
  const ticket = ++seq
  loading.value = true
  try {
    const next = await api.get<MacManagementResponse>('/api/mac/management')
    if (ticket !== seq || unmounted) return
    if (next.host !== 'mac_os') {
      visible.value = false
      state.value = null
      loadError.value = ''
      return
    }
    visible.value = true
    state.value = next
    loadError.value = ''
  } catch (error) {
    if (ticket !== seq || unmounted) return
    const status = (error as { status?: number } | null)?.status
    if (status === 404) {
      visible.value = false
      state.value = null
      loadError.value = ''
      return
    }
    if (!state.value) {
      visible.value = true
      loadError.value = t('Could not load this Mac’s settings.')
    }
  } finally {
    if (ticket === seq && !unmounted) {
      loading.value = false
      schedule(pendingAction.value ? 500 : 2500)
    }
  }
}

async function act(body: ActionBody, fallback: string): Promise<void> {
  if (busy.value) return
  posting.value = true
  pendingActionName.value = body.action
  requestError.value = ''
  try {
    const reply = await api.post<{ ok?: boolean }>('/api/mac/management', body)
    if (!reply?.ok) throw new Error('refused')
    await refresh()
  } catch {
    requestError.value = t(fallback)
    void refresh()
  } finally {
    posting.value = false
    pendingActionName.value = null
    if (!unmounted) schedule(pendingAction.value ? 500 : 2500)
  }
}

function writeKeepAwake(): void {
  const current = native.value?.keepAwake
  if (current === null || current === undefined || busy.value) return
  void act({ action: 'setKeepAwake', on: !current }, SETTING_REFUSED)
}

function writeLogin(on: boolean): void {
  if (busy.value) return
  void act({ action: 'setStartAtSignIn', on }, SETTING_REFUSED)
}

function writeAutomatic(on: boolean): void {
  if (busy.value) return
  void act({ action: 'setAutomaticUpdates', on }, SETTING_REFUSED)
}

function checkForUpdates(): void {
  if (busy.value) return
  void act({ action: 'checkForUpdates' }, CHECK_REFUSED)
}

onMounted(() => {
  unmounted = false
  void refresh()
})

onBeforeUnmount(() => {
  unmounted = true
  seq += 1
  if (refreshTimer !== undefined) {
    clearTimeout(refreshTimer)
    refreshTimer = undefined
  }
})
</script>

<style scoped>
.mac-management-rows { display: flex; flex-direction: column; }
.mac-management-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-4);
  min-height: var(--touch);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm);
}
.mac-management-row > div { min-width: 0; overflow-wrap: anywhere; }
.mac-management-row :deep(.settings-switch) { margin-inline-start: auto; }
.mac-management-row .section-title { margin-bottom: var(--space-1); }
.mac-management-updates { display: flex; flex-direction: column; border-top: 1px solid var(--border); }
.mac-management-updates-row { flex-wrap: wrap; }
.mac-management-key { color: var(--fg3); line-height: 1.5; }
.mac-management-value { flex: 1 1 9rem; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.mac-management-switch { flex: none; margin-left: auto; align-items: flex-end; }
.mac-management-state {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--fg);
  font-weight: 600;
  line-height: 1.5;
}
.mac-management-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--fg3); }
.mac-management-dot--ok { background: var(--success); }
.mac-management-dot--warn { background: var(--warning); }
.mac-management-updates-row .btn-small { min-height: var(--touch); margin-inline-start: auto; }
.mac-management-updates-row .btn-small:disabled { opacity: 0.5; cursor: not-allowed; transform: none; }
.mac-management-updates-row .btn-small:disabled:hover { background: var(--bg3); border-color: var(--border); }
.mac-management-host-hint { padding: var(--space-2) 0 var(--space-3); }
.mac-management-status { padding: var(--space-2) 0 0; }
.action-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); flex-wrap: wrap; }
.action-result { font-size: var(--text-sm); color: var(--fg2); padding: 4px 0; }
@container chat-pane (max-width: 360px) {
  .mac-management-row { gap: var(--space-2); }
}
</style>
