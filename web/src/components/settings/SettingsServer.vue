<template>
  <!-- The bind address is read when the engine starts. -->
  <div v-if="section === 'network'" class="card">
    <div class="settings-card-header">
      <h2 class="section-title">Network access</h2>
      <p class="hint">
        Where this engine listens. Other devices need it to listen on every network
        interface; the password protects it either way. Takes effect after a restart.
      </p>
    </div>
    <label class="settings-field">
      <span class="ws-label">Listen on</span>
      <select
        class="routine-select"
        :value="hostChoice"
        :disabled="!routines || routinesSaving"
        @change="saveHost(($event.target as HTMLSelectElement).value)"
      >
        <option value="">Every network interface (LAN, Tailscale)</option>
        <option value="127.0.0.1">This computer only</option>
        <option v-if="customHost" :value="customHost">Custom address: {{ customHost }}</option>
      </select>
    </label>
    <p v-if="hostPending" class="hint hint--warn" role="status">
      Saved. Restart Ciaobot to listen on {{ effectiveHost }}.
    </p>
  </div>

  <div v-else id="settings-source-checkout" class="card">
    <div class="settings-card-header">
      <h2 class="section-title">Source checkout</h2>
      <p class="hint">Folder used when restarting an engine that runs from source.</p>
    </div>
    <div class="checkout-row">
        <label class="settings-field checkout-field">
          <span class="ws-label">Source checkout</span>
          <input
            v-model="appRepoDraft"
            type="text"
            class="routine-input"
            placeholder="/absolute/path/to/ciaobot"
            spellcheck="false"
            autocomplete="off"
            :disabled="!routines || routinesSaving"
            @keydown.enter.prevent="saveAppRepo"
          />
        </label>
        <button
          class="btn-secondary btn-small"
          type="button"
          :disabled="!routines || routinesSaving || appRepoDraft.trim() === (routines?.app_repo || '')"
          @click="saveAppRepo"
        >Save</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { RoutineSettings } from '../../lib/types'

// The settings store is owned by SettingsView (it also feeds the Providers tab).
const props = defineProps<{
  section: 'network' | 'source-checkout'
  routines: RoutineSettings | null
  routinesSaving: boolean
  saveRoutines: (patch: Record<string, unknown>) => Promise<void>
}>()

const LOOPBACK = '127.0.0.1'

const defaultHost = computed(() => props.routines?.server_defaults?.pwa_host || '0.0.0.0')

const storedHost = computed(() => props.routines?.pwa_host || '')
const customHost = computed(() =>
  storedHost.value && storedHost.value !== LOOPBACK && storedHost.value !== defaultHost.value
    ? storedHost.value
    : '',
)
const hostChoice = computed(() =>
  storedHost.value === defaultHost.value ? '' : storedHost.value,
)
const effectiveHost = computed(() => storedHost.value || defaultHost.value)
const hostPending = computed(
  () => !!props.routines?.server_running && props.routines.server_running.pwa_host !== effectiveHost.value,
)

const appRepoDraft = ref('')
watch(
  () => props.routines?.app_repo,
  (value) => {
    appRepoDraft.value = value || ''
  },
  { immediate: true },
)

function saveHost(value: string) {
  void props.saveRoutines({ pwa_host: value })
}

function saveAppRepo() {
  void props.saveRoutines({ app_repo: appRepoDraft.value.trim() })
}
</script>

<style scoped src="./settingsPanels.css"></style>

<style scoped>
/* The checkout path and its Save button read as one control. */
.checkout-row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-2);
}
.checkout-field {
  flex: 1 1 auto;
  min-width: 0;
}
.checkout-row .btn-small {
  flex: 0 0 auto;
  min-height: var(--touch);
}

</style>
