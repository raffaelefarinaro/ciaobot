<template>
  <section class="card" aria-labelledby="dictation-title">
    <div class="settings-card-header">
      <h2 id="dictation-title" class="section-title">{{ t('Dictation') }}</h2>
    </div>
    <div class="setting-row">
      <div v-if="engine" class="dictation-choices" role="group" aria-labelledby="dictation-title">
        <button type="button" data-dictation-op="apple" :aria-pressed="engine === 'apple'"
          :disabled="!!busy || failed || changing" @click="run('apple')">
          <span>{{ t('Apple Dictation') }}<small>{{ t('Built in') }}</small></span>
        </button>
        <button type="button" :data-dictation-op="fluidOp" :aria-pressed="engine === 'fluid'"
          :disabled="busy || failed || changing || (needsDownload && !canDownload)" @click="run(fluidOp)">
          <TransferFill v-if="downloading" :percent="progress * 100" />
          <span>Fluid Speech Pro<small>
            <template v-if="downloading">{{ t('Downloading…') }}</template>
            <template v-else-if="state === 'installed'">{{ t('Installed') }}</template>
            <template v-else><span v-if="needsDownload && canDownload && !failed" class="sr-only">{{ t('Download and use') }} </span>652 MB</template>
          </small></span>
          <span v-if="downloading" class="transfer-status">{{ percent }}</span>
          <span v-else-if="needsDownload && canDownload && !failed" class="transfer-status">
            <template v-if="state === 'error'">{{ t('Retry') }}</template>
            <AppIcon v-else name="download" :size="20" />
          </span>
        </button>
      </div>
      <div class="dictation-info">
        <div class="routine-info">
          <span v-if="!engine" class="routine-name">Fluid Speech Pro</span>
          <p v-if="localFluid" class="hint">{{ t('Fluid Speech Pro transcribes offline on your {device}. Your audio stays there. Apple handles unsupported languages and voice mode.').replace('{device}', isPhone() ? 'iPhone' : 'iPad') }}</p>
          <p v-else-if="engine" class="hint">{{ t('Dictation runs on this device. Stop recording to insert the text at the cursor. Apple handles unsupported languages and voice mode.') }}</p>
          <p v-else class="hint">{{ t('Apple handles dictation by default. After this optional download (about 652 MB), Dictate automatically uses Fluid Speech Pro on this device for supported languages. Voice mode stays the same.') }}</p>
          <p v-if="languageNote" class="hint language-note" role="note">{{ languageNote }}</p>
          <p v-if="macSource && needsDownload && canDownload" class="hint">{{ t('Download models from your connected Mac. They run on this device even when disconnected.') }}</p>
          <p v-if="!failed && needsDownload && !canDownload" class="hint" role="status">
            {{ macSource ? modelMissingOnMac(macName) : t('Update the Ciaobot iOS app to download models from your Mac.') }}
          </p>
          <p v-if="mobile" class="hint">FluidVoice · CC BY 4.0</p>
        </div>
        <ModelRemoveButton v-if="!failed && (state === 'installed' || (state === 'error' && canRemove))" data-dictation-op="remove" :aria-label="t('Remove Fluid Speech Pro')" :disabled="!!busy" @click="run('remove')" />
      </div>
      <div class="model-actions">
        <span v-if="failed" class="action-result --error" role="alert">{{ t('Could not update the dictation model. Check its status and try again.') }}</span>
        <span v-else-if="state === 'error'" class="action-result --error" role="alert">{{ canDownload ? t('Fluid Speech Pro is unavailable. Retry the download.') : t('Unavailable') }}</span>
        <span v-else-if="!engine || changing" role="status" :class="{ 'sr-only': engine && downloading }">
          <template v-if="state === 'checking'">{{ t('Checking…') }}</template>
          <template v-else-if="state === 'removing'">{{ t('Removing…') }}</template>
          <template v-else-if="downloading">{{ t('Downloading…') }} {{ percent }}</template>
          <template v-else>{{ state === 'installed' ? t('Installed') : t('Not installed') }}</template>
        </span>
        <button v-if="failed" class="btn-secondary btn-small" :disabled="!!busy" @click="refresh">{{ t('Check again') }}</button>
        <button v-else-if="needsDownload && macSource && !canDownload" class="set-link set-link--quiet" :disabled="!!busy" @click="refresh">{{ t('Recheck') }}</button>
        <button v-if="!engine && !failed && needsDownload && (canDownload || macSource)" class="btn-secondary btn-small" :class="{ unavailable: !canDownload }" data-dictation-op="download" :disabled="!!busy || !canDownload" @click="run('download')">
          {{ state === 'error' ? t('Retry') : t('Download') }}
        </button>
        <button v-else-if="!failed && state === 'downloading' && canCancel" class="btn-secondary btn-small" data-dictation-op="cancel" :disabled="!!busy" @click="run('cancel')">{{ t('Cancel') }}</button>
      </div>
      <progress v-if="downloading" :class="{ 'sr-only': engine }" :value="progress" max="1" aria-label="Fluid Speech Pro" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import { formatLocale, locale, t } from '../../i18n'
import { modelMissingOnMac, type DictationHandler, type DictationOp, type DictationStatus } from '../../lib/voiceModels'
import { isIosClient, isPhone, nativeServerLabel } from '../../lib/pwaPlatform'
import { appleOnlyDictation } from '../../lib/voiceLanguages'
import AppIcon from '../AppIcon.vue'
import TransferFill from '../TransferFill.vue'
import ModelRemoveButton from './ModelRemoveButton.vue'

const props = defineProps<{ handler: DictationHandler }>()
const state = ref<DictationStatus['state']>('checking')
const engine = ref<DictationStatus['engine']>()
const changing = computed(() => ['checking', 'downloading', 'removing'].includes(state.value))
const progress = ref(0)
const canRemove = ref(false)
const canCancel = ref(false)
const macSource = ref(false)
const macName = ref('')
const available = ref(false)
const mobile = computed(() => isIosClient() || macSource.value)
const localFluid = computed(() => mobile.value && state.value === 'installed' && (!engine.value || engine.value === 'fluid'))
// Shown while Fluid Speech Pro is the choice but cannot take the interface language.
const languageNote = computed(() => {
  if (state.value !== 'installed' || engine.value === 'apple' || !appleOnlyDictation[locale.value]) return ''
  const language = new Intl.DisplayNames(formatLocale.value, { type: 'language' }).of(locale.value) ?? locale.value
  return t('{model} doesn’t support {language}. Apple is used for it instead.').replace('{model}', 'Fluid Speech Pro').replace('{language}', () => language)
})
const needsDownload = computed(() => state.value === 'absent' || state.value === 'error')
// Older iOS handlers fetch directly from the vendor. Keep their removal path only.
const canDownload = computed(() => !mobile.value || (macSource.value && available.value))
const failed = ref(false)
const fluidOp = computed(() => needsDownload.value ? 'download' : 'fluid')
const downloading = computed(() => !failed.value && state.value === 'downloading')
const percent = computed(() => progress.value.toLocaleString(formatLocale.value, { style: 'percent' }))
const busy = ref(false)
let poll: ReturnType<typeof setTimeout> | undefined
let sequence = 0

function refresh() {
  if (!document.hidden && !busy.value) void run('status')
}

async function run(op: DictationOp, retries = 2) {
  if (busy.value || (op === 'download' && !canDownload.value)) return
  if ((op === 'apple' || op === 'fluid') && (!engine.value || engine.value === op || state.value !== 'installed')) return
  clearTimeout(poll)
  // A user action takes precedence over an outstanding progress read.
  const ticket = ++sequence
  busy.value = op !== 'status'
  try {
    const reply = await props.handler.postMessage({ op })
    if (ticket !== sequence) return
    state.value = reply.state
    engine.value = reply.engine
    progress.value = Number.isFinite(reply.progress) ? Math.max(0, Math.min(1, reply.progress)) : 0
    canRemove.value = reply.canRemove === true
    canCancel.value = reply.canCancel !== false
    macSource.value = reply.macSource === true
    available.value = reply.available === true
    failed.value = false
    if (changing.value) {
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
onMounted(async () => { macName.value = await nativeServerLabel() })
useEventListener(window, 'focus', refresh)
useEventListener(document, 'visibilitychange', refresh)
onUnmounted(() => {
  sequence++
  clearTimeout(poll)
})
</script>

<style scoped>
.dictation-choices {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}
.dictation-choices button {
  position: relative;
  isolation: isolate;
  min-width: 0;
  overflow-wrap: anywhere;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.dictation-choices button::before {
  content: '';
  flex: 0 0 16px;
  height: 16px;
  box-sizing: border-box;
  border-radius: 50%;
  border: 1px solid var(--fg3);
}
.dictation-choices button[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent) 7%, var(--bg));
  border-color: var(--accent);
}
.dictation-choices button[aria-pressed="true"]::before { border: 5px solid var(--accent); }
.dictation-choices button:enabled:hover { border-color: var(--accent); }
.transfer-status {
  display: flex;
  margin-inline-start: auto;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.dictation-choices .upload-water { border-radius: inherit; }
.dictation-choices button:has(.upload-water) { border-color: var(--upload-mint); }
.dictation-choices button:disabled { cursor: default; color: var(--fg2); opacity: 1; }
.dictation-choices small { display: block; margin-top: var(--space-1); color: var(--fg2); font-size: var(--text-sm); }
.dictation-choices button:has(.upload-water),
.dictation-choices button:has(.upload-water) :is(.transfer-status, small) { color: var(--fg); }
.dictation-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-4);
}
.dictation-info .routine-info { flex: 1 1 18rem; }
.model-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.model-actions:empty { display: none; }
progress:not(.sr-only) { width: 100%; accent-color: var(--accent); }
.model-actions button.unavailable { color: var(--fg2); cursor: not-allowed; }
</style>
