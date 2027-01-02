<template>
  <section class="card" aria-labelledby="dictation-title">
    <div class="settings-card-header">
      <h2 id="dictation-title" class="section-title">{{ t('Dictation') }}</h2>
    </div>
    <SkeletonLoader v-if="!engine && !failed && state === 'checking'" variant="custom" :label="t('Checking…')">
      <div class="setting-row">
        <div class="voice-picker"><span class="sk-line sk-line--label"></span><span class="sk-input"></span></div>
        <span class="sk-line sk-line--sub"></span>
      </div>
    </SkeletonLoader>
    <div v-else class="setting-row">
      <div v-if="engine" class="voice-picker">
        <label for="dictation-picker">{{ t('Model') }}</label>
        <div ref="picker" class="dictation-picker" @keydown.esc.stop="closePicker" @focusout="leavePicker">
          <!-- Empty op keeps opening the picker out of the playback bridge's click handler. -->
          <button id="dictation-picker" ref="trigger" type="button" class="routine-select" data-dictation-op=""
            aria-controls="dictation-options" :aria-expanded="open" :aria-disabled="locked"
            @click="open = !locked && !open" @keydown.down.prevent="focusChoice(1)" @keydown.up.prevent="focusChoice(-1)">
            {{ engine === 'fluid' ? fluidLabel : systemLabel }}
          </button>
          <!-- Native clients authorize each operation from a trusted button click. -->
          <div v-show="open" id="dictation-options" class="dictation-choices" role="group" aria-labelledby="dictation-title"
            @keydown.down.prevent="focusChoice(1)" @keydown.up.prevent="focusChoice(-1)">
            <button type="button" :data-dictation-op="system" :aria-pressed="engine === system"
              :disabled="locked" @click="choose(system)">{{ systemLabel }}</button>
            <button type="button" :data-dictation-op="fluidOp" :aria-pressed="engine === 'fluid'"
              :disabled="locked || (needsDownload && !canDownload)" @click="choose(fluidOp)">
              {{ fluidLabel }}
              <span v-if="needsDownload"> · {{ !canDownload ? t('Unavailable') : state === 'error' ? t('Retry') : t('Download and use') }}</span>
            </button>
          </div>
        </div>
      </div>
      <div v-if="engine && downloading" class="transfer">
        <TransferFill :percent="progress * 100" />
        <span>{{ fluidName }} · {{ t('Downloading…') }}</span>
        <span class="transfer-status">{{ percent }}</span>
      </div>
      <div class="dictation-info">
        <div class="routine-info">
          <span v-if="engine === system && state === 'installed'" class="routine-name">{{ fluidName }} · {{ t('Installed') }}</span>
          <span v-if="!engine" class="routine-name">Fluid Speech Pro</span>
          <p v-if="android" class="hint">{{ t('Fluid Speech Pro transcribes offline. Android handles unsupported languages.') }}</p>
          <p v-else-if="localFluid" class="hint">{{ t('Fluid Speech Pro transcribes offline on your {device}. Your audio stays there. Apple handles unsupported languages and voice mode.').replace('{device}', isPhone() ? 'iPhone' : 'iPad') }}</p>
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
        <button v-if="showDownloadAction" class="btn-secondary btn-small" :class="{ unavailable: !canDownload }" data-dictation-op="download" :disabled="!!busy || !canDownload" @click="run('download')">
          {{ state === 'error' ? t('Retry') : t('Download') }}
        </button>
        <button v-else-if="!failed && state === 'downloading' && canCancel" class="btn-secondary btn-small" data-dictation-op="cancel" :disabled="!!busy" @click="run('cancel')">{{ t('Cancel') }}</button>
      </div>
      <progress v-if="downloading" :class="{ 'sr-only': engine }" :value="progress" max="1" aria-label="Fluid Speech Pro" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { onClickOutside, useEventListener } from '@vueuse/core'
import { formatLocale, locale, t } from '../../i18n'
import { modelMissingOnMac, type DictationHandler, type DictationOp, type DictationStatus } from '../../lib/voiceModels'
import { isIosClient, isPhone, nativeServerLabel } from '../../lib/pwaPlatform'
import { appleOnlyDictation } from '../../lib/voiceLanguages'
import SkeletonLoader from '../SkeletonLoader.vue'
import TransferFill from '../TransferFill.vue'
import ModelRemoveButton from './ModelRemoveButton.vue'

const props = defineProps<{ handler: DictationHandler; android?: boolean }>()
const system = props.android ? 'android' : 'apple'
const state = ref<DictationStatus['state']>('checking')
const engine = ref<DictationStatus['engine']>()
const changing = computed(() => ['checking', 'downloading', 'removing'].includes(state.value))
const progress = ref(0)
const canRemove = ref(false)
const canCancel = ref(false)
const macSource = ref(false)
const macName = ref('')
const available = ref(false)
const mobile = computed(() => props.android || isIosClient() || macSource.value)
const localFluid = computed(() => mobile.value && state.value === 'installed' && (!engine.value || engine.value === 'fluid'))
// Shown while Fluid Speech Pro is the choice but cannot take the interface language.
const languageNote = computed(() => {
  if (props.android || state.value !== 'installed' || engine.value === 'apple' || !appleOnlyDictation[locale.value]) return ''
  const language = new Intl.DisplayNames(formatLocale.value, { type: 'language' }).of(locale.value) ?? locale.value
  return t('{model} doesn’t support {language}. Apple is used for it instead.').replace('{model}', 'Fluid Speech Pro').replace('{language}', () => language)
})
const needsDownload = computed(() => state.value === 'absent' || state.value === 'error')
// Older iOS handlers fetch directly from the vendor. Keep their removal path only.
const canDownload = computed(() => props.android || !mobile.value || (macSource.value && available.value))
const failed = ref(false)
const showDownloadAction = computed(() => !failed.value && (engine.value
  ? state.value === 'error' && canDownload.value
  : needsDownload.value && (canDownload.value || macSource.value)))
const fluidOp = computed(() => needsDownload.value ? 'download' : 'fluid')
const downloading = computed(() => !failed.value && state.value === 'downloading')
const percent = computed(() => progress.value.toLocaleString(formatLocale.value, { style: 'percent' }))
const busy = ref(false)
const fluidName = 'Fluid Speech Pro'
const systemLabel = computed(() => `${props.android ? 'Android' : t('Apple Dictation')} · ${t('Built in')}`)
const fluidLabel = computed(() => {
  const detail = state.value === 'installed' ? (mobile.value ? t('Installed') : t('On this Mac')) : props.android ? '801 MB' : '652 MB'
  return `${fluidName} · ${t('25 languages')} · ${detail}`
})
const locked = computed(() => busy.value || failed.value || changing.value)
const open = ref(false)
const picker = ref<HTMLElement>()
const trigger = ref<HTMLButtonElement>()
onClickOutside(picker, () => { open.value = false })

function leavePicker(event: FocusEvent) {
  if (event.relatedTarget && !picker.value?.contains(event.relatedTarget as Node)) open.value = false
}

function closePicker() {
  open.value = false
  trigger.value?.focus()
}

async function focusChoice(step: number) {
  if (locked.value) return
  open.value = true
  await nextTick()
  const choices = Array.from(picker.value?.querySelectorAll<HTMLButtonElement>('.dictation-choices button:enabled') ?? [])
  const index = choices.findIndex(button => button === document.activeElement)
  choices[index < 0 ? (step > 0 ? 0 : choices.length - 1) : (index + step + choices.length) % choices.length]?.focus()
}

function choose(op: DictationOp) {
  closePicker()
  void run(op)
}

let poll: ReturnType<typeof setTimeout> | undefined
let sequence = 0

function refresh() {
  if (!document.hidden && !busy.value) void run('status')
}

async function run(op: DictationOp, retries = 2) {
  if (busy.value || (op === 'download' && !canDownload.value)) return
  if ((op === system || op === 'fluid') && (!engine.value || engine.value === op || state.value !== 'installed')) return
  clearTimeout(poll)
  // A user action takes precedence over an outstanding progress read.
  const ticket = ++sequence
  busy.value = op !== 'status'
  try {
    const reply = await props.handler.postMessage({ op })
    if (ticket !== sequence) return
    state.value = reply.state
    engine.value = reply.engine
    if (!reply.engine || changing.value) open.value = false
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
useEventListener(window, 'blur', () => { open.value = false })
useEventListener(document, 'visibilitychange', refresh)
onUnmounted(() => {
  sequence++
  clearTimeout(poll)
})
</script>

<style scoped>
.voice-picker .sk-line { width: 5rem; }
.voice-picker .sk-input { flex: 1 1 16rem; min-height: var(--touch); }
.dictation-picker { position: relative; flex: 1 1 16rem; min-width: 0; }
.dictation-picker .routine-select { min-height: var(--touch); text-align: start; cursor: pointer; }
.dictation-choices {
  position: absolute;
  inset: calc(100% + 4px) 0 auto;
  z-index: 2;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: var(--space-1);
}
.dictation-choices button {
  display: block;
  width: 100%;
  min-height: var(--touch);
  padding: var(--space-2);
  background: transparent;
  color: var(--fg);
  text-align: start;
  font-size: var(--text-sm);
  border: 0;
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.dictation-choices button[aria-pressed="true"] { color: var(--accent); font-weight: 600; }
.dictation-choices button:enabled:hover, .dictation-choices button:focus-visible { background: var(--bg); }
.dictation-choices button:disabled { color: var(--fg2); cursor: not-allowed; }
@media (pointer: coarse) {
  .dictation-picker .routine-select, .dictation-choices button { font-size: max(16px, var(--text-sm)); }
}
.transfer {
  position: relative;
  isolation: isolate;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--upload-mint);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg);
}
.transfer .upload-water { border-radius: inherit; }
.transfer-status { margin-inline-start: auto; font-variant-numeric: tabular-nums; font-weight: 600; }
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
