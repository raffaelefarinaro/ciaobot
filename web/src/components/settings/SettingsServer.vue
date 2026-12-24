<template>
  <!-- The source checkout is only needed when working on Ciaobot itself. -->
  <div id="settings-source-checkout" class="card">
    <div class="settings-card-header">
      <h2 class="section-title developer-title">
        <button
          type="button"
          class="developer-toggle"
          :aria-expanded="developerOpen ? 'true' : 'false'"
          aria-controls="developer-panel"
          @click="developerOpen = !developerOpen"
        >
          <svg class="developer-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
          <span>{{ t('Developer') }}</span>
        </button>
      </h2>
      <p class="hint">
        {{ t('For working on Ciaobot itself. On a macOS source checkout, Restart deploys from the checkout set here.') }}
      </p>
    </div>
    <div v-if="developerOpen" id="developer-panel" class="developer-panel">
      <div class="checkout-row">
        <label class="settings-field checkout-field">
          <span class="ws-label">{{ t('Source checkout') }}</span>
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
        >{{ t('Save') }}</button>
      </div>
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { ref, watch } from 'vue'
import type { RoutineSettings } from '../../lib/types'

// The settings store is owned by SettingsView (it also feeds the Providers tab).
const props = defineProps<{
  routines: RoutineSettings | null
  routinesSaving: boolean
  saveRoutines: (patch: Record<string, unknown>) => Promise<void>
}>()

/** Closed on every visit; nothing here is worth remembering open. */
const developerOpen = ref(false)

const appRepoDraft = ref('')
watch(
  () => props.routines?.app_repo,
  (value) => {
    appRepoDraft.value = value || ''
  },
  { immediate: true },
)

function saveAppRepo() {
  void props.saveRoutines({ app_repo: appRepoDraft.value.trim() })
}
</script>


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

.developer-title { margin: 0; }
.developer-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  padding: 0 var(--space-2) 0 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  letter-spacing: inherit;
  cursor: pointer;
}
.developer-toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.developer-chevron { transition: transform 120ms var(--ease); }
.developer-toggle[aria-expanded='true'] .developer-chevron { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .developer-chevron { transition: none; } }
.developer-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
</style>
