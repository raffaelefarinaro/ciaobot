<template>
  <div class="device-row">
    <div>
      <h3 class="section-title">Start at sign-in</h3>
      <p id="mac-login-detail" class="hint">{{ loginDetail }}</p>
    </div>
    <SettingsSwitch
      v-if="loginEnabled !== null"
      aria-label="Start at sign-in"
      aria-describedby="mac-login-detail"
      :checked="loginEnabled" :disabled="!!pending" :busy="pending === 'setStartAtSignIn'"
      @toggle="write('setStartAtSignIn', !loginEnabled)"
    />
    <button v-else-if="typeof login?.retry === 'boolean'" class="btn-small" type="button" :disabled="!!pending"
      @click="write('setStartAtSignIn', login.retry)">
      {{ login.retry ? 'Set up sign-in' : 'Try turning off again' }}
    </button>
  </div>
  <div class="device-row">
    <div>
      <h3 class="section-title">Show in menu bar</h3>
      <p id="mac-menu-bar-detail" class="hint">{{ menuBarDetail }}</p>
    </div>
    <SettingsSwitch
      v-if="showInMenuBar !== null"
      aria-label="Show in menu bar"
      aria-describedby="mac-menu-bar-detail"
      :checked="showInMenuBar" :disabled="!!pending" :busy="pending === 'setShowInMenuBar'"
      @toggle="write('setShowInMenuBar', !showInMenuBar)"
    />
  </div>
  <p v-if="error" class="action-result" role="alert">{{ error }}</p>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  MAC_APP_SETTINGS_CHANGED, readMacAppSettings, requestMacDevicePreference,
  type MacAppSettings, type MacDevicePreference,
} from '../../lib/macAppSettings'
import SettingsSwitch from './SettingsSwitch.vue'

const emit = defineEmits<{ summary: [value: { login: string; menuBar: string }] }>()
const snapshot = ref<MacAppSettings | null>(null)
const pending = ref<MacDevicePreference | null>(null)
const loaded = ref(false)
const error = ref('')
const login = computed(() => snapshot.value?.startAtSignIn)
const loginEnabled = computed(() => login.value?.enabled ?? null)
const showInMenuBar = computed(() => snapshot.value?.showInMenuBar ?? null)
const loginDetail = computed(() => {
  if (!loaded.value) return 'Checking macOS login items…'
  if (login.value?.detail) return login.value.detail
  return login.value
    ? 'Open Ciaobot when you log in to macOS.'
    : 'Check Start at Login in the Ciaobot menu bar settings if available.'
})
const menuBarDetail = computed(() => {
  if (!loaded.value) return 'Checking the Mac app…'
  if (showInMenuBar.value === null) return 'This setting is unavailable in this version of the Mac app.'
  return showInMenuBar.value
    ? 'Keep Ciaobot in the menu bar for quick access.'
    : 'You can reopen Ciaobot from the Dock.'
})

function preferenceLabel(value: boolean | null): string {
  if (value !== null) return value ? 'On' : 'Off'
  return loaded.value ? 'Unavailable' : 'Checking…'
}

watch([loginEnabled, showInMenuBar, loaded, login], () => emit('summary', {
  login: typeof login.value?.retry === 'boolean' ? 'Needs attention' : preferenceLabel(loginEnabled.value),
  menuBar: preferenceLabel(showInMenuBar.value),
}), { immediate: true })

let sequence = 0
async function refresh(): Promise<void> {
  const current = ++sequence
  const next = await readMacAppSettings()
  if (current !== sequence) return
  snapshot.value = next
  loaded.value = true
}

async function write(op: MacDevicePreference, on: boolean): Promise<void> {
  if (pending.value) return
  pending.value = op
  error.value = ''
  const current = ++sequence
  const next = await requestMacDevicePreference(op, on)
  if (current === sequence && next) snapshot.value = next
  if (!next) {
    error.value = 'The Mac app did not change this setting. Try again or check the Ciaobot menu.'
    await refresh()
  }
  pending.value = null
}

onMounted(() => {
  window.addEventListener(MAC_APP_SETTINGS_CHANGED, refresh)
  window.addEventListener('focus', refresh)
  void refresh()
})
onBeforeUnmount(() => {
  sequence += 1
  window.removeEventListener(MAC_APP_SETTINGS_CHANGED, refresh)
  window.removeEventListener('focus', refresh)
})
</script>

<style scoped src="./settingsPanels.css"></style>
<style scoped>
.device-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-4);
  min-height: var(--touch);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
}
.device-row > div { min-width: 0; overflow-wrap: anywhere; }
.device-row :deep(.settings-switch) { margin-inline-start: auto; }
.device-row .section-title { margin-bottom: var(--space-1); }
@container chat-pane (max-width: 360px) {
  .device-row { gap: var(--space-2); }
}
</style>
