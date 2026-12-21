<template>
  <section class="card" aria-labelledby="dictation-title">
    <div class="settings-card-header">
      <h2 id="dictation-title" class="section-title">{{ t('Dictation') }}</h2>
    </div>
    <div class="setting-row">
      <div class="routine-info">
        <span class="routine-name">Fluid Speech Pro</span>
        <p v-if="mobile" class="hint">FluidVoice · CC BY 4.0</p>
        <p class="hint">{{ t('Apple handles dictation by default. After this optional download (about 652 MB), Dictate automatically uses Fluid Speech Pro on this device for supported languages. Voice mode stays the same.') }}</p>
        <p v-if="macSource && (!needsDownload || canDownload)" class="hint">{{ t('Download models from your connected Mac. They run on this device even when disconnected.') }}</p>
        <p v-if="!failed && needsDownload && !canDownload" class="hint" role="status">
          {{ macSource ? t('Connect to your Mac and download this model there first. Then recheck.') : t('Update the Ciaobot iOS app to download models from your Mac.') }}
        </p>
      </div>
      <div class="model-actions">
        <span v-if="failed" class="action-result --error" role="alert">{{ t('Could not update the dictation model. Check its status and try again.') }}</span>
        <span v-else-if="state === 'error'" class="action-result --error" role="alert">{{ canDownload ? t('Fluid Speech Pro is unavailable. Retry the download.') : t('Unavailable') }}</span>
        <span v-else role="status">
          <template v-if="state === 'checking'">{{ t('Checking…') }}</template>
          <template v-else-if="state === 'removing'">{{ t('Removing…') }}</template>
          <template v-else-if="state === 'downloading'">{{ t('Downloading…') }} {{ progress.toLocaleString(formatLocale, { style: 'percent' }) }}</template>
          <template v-else>{{ state === 'installed' ? t('Installed') : t('Not installed') }}</template>
        </span>
        <button v-if="failed" class="btn-secondary btn-small" :disabled="!!busy" @click="refresh">{{ t('Check again') }}</button>
        <button v-else-if="needsDownload && macSource && !canDownload" class="set-link set-link--quiet" :disabled="!!busy" @click="refresh">{{ t('Recheck') }}</button>
        <button v-if="!failed && needsDownload && (canDownload || macSource)" class="btn-secondary btn-small" :class="{ unavailable: !canDownload }" data-dictation-op="download" :disabled="!!busy || !canDownload" @click="run('download')">
          {{ state === 'error' ? t('Retry') : t('Download') }}
        </button>
        <button v-else-if="!failed && state === 'downloading' && canCancel" class="btn-secondary btn-small" data-dictation-op="cancel" :disabled="!!busy" @click="run('cancel')">{{ t('Cancel') }}</button>
        <button v-if="!failed && (state === 'installed' || (state === 'error' && canRemove))" class="set-link set-link--quiet" data-dictation-op="remove" :disabled="!!busy" @click="run('remove')">{{ t('Remove') }}</button>
      </div>
      <progress v-if="!failed && state === 'downloading'" :value="progress" max="1" aria-label="Fluid Speech Pro" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import { formatLocale, t } from '../../i18n'
import type { DictationHandler, DictationOp, DictationStatus } from '../../lib/voiceModels'
import { isIosClient } from '../../lib/pwaPlatform'

const props = defineProps<{ handler: DictationHandler }>()
const state = ref<DictationStatus['state']>('checking')
const progress = ref(0)
const canRemove = ref(false)
const canCancel = ref(false)
const macSource = ref(false)
const available = ref(false)
const mobile = computed(() => isIosClient() || macSource.value)
const needsDownload = computed(() => state.value === 'absent' || state.value === 'error')
// Older iOS handlers fetch directly from the vendor. Keep their removal path only.
const canDownload = computed(() => !mobile.value || (macSource.value && available.value))
const failed = ref(false)
const busy = ref(false)
let poll: ReturnType<typeof setTimeout> | undefined
let sequence = 0

function refresh() {
  if (!document.hidden && !busy.value) void run('status')
}

async function run(op: DictationOp, retries = 2) {
  if (busy.value || (op === 'download' && !canDownload.value)) return
  clearTimeout(poll)
  // A user action takes precedence over an outstanding progress read.
  const ticket = ++sequence
  busy.value = op !== 'status'
  try {
    const reply = await props.handler.postMessage({ op })
    if (ticket !== sequence) return
    state.value = reply.state
    progress.value = reply.progress
    canRemove.value = reply.canRemove === true
    canCancel.value = reply.canCancel !== false
    macSource.value = reply.macSource === true
    available.value = reply.available === true
    failed.value = false
    if (['checking', 'downloading', 'removing'].includes(reply.state)) {
      poll = setTimeout(refresh, 1000)
    }
  } catch {
    if (ticket !== sequence) return
    // iOS can still be entering the foreground at mount. Never replay a click.
    if (op === 'status' && retries > 0) {
      poll = setTimeout(() => {
        if (!document.hidden) void run('status', retries - 1)
      }, 750)
    } else failed.value = true
  } finally {
    if (ticket === sequence) busy.value = false
  }
}

onMounted(refresh)
useEventListener(window, 'focus', refresh)
useEventListener(document, 'visibilitychange', refresh)
onUnmounted(() => {
  sequence++
  clearTimeout(poll)
})
</script>

<style scoped>
.model-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
progress { width: 100%; accent-color: var(--accent); }
.model-actions button.unavailable { color: var(--fg2); cursor: not-allowed; }
</style>
