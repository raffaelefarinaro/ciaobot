<template>
  <section class="card" aria-labelledby="dictation-title">
    <div class="settings-card-header">
      <h2 id="dictation-title" class="section-title">{{ t('Dictation') }}</h2>
    </div>
    <SkeletonLoader v-if="!engine && !failed && fluid.state === 'checking'" variant="custom" :label="t('Checking…')">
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
            {{ selected?.label ?? systemLabel }}
          </button>
          <!-- Native clients authorize each operation from a trusted button click. -->
          <div v-show="open" id="dictation-options" class="dictation-choices" role="group" aria-labelledby="dictation-title"
            @keydown.down.prevent="focusChoice(1)" @keydown.up.prevent="focusChoice(-1)">
            <button type="button" :data-dictation-op="system" :aria-pressed="engine === system"
              :disabled="locked" @click="choose(system)">{{ systemLabel }}</button>
            <button v-for="model in models" :key="model.id" type="button" :data-dictation-op="model.op" :aria-pressed="engine === model.id"
              :disabled="locked || (model.state !== 'installed' && (changing || !model.canDownload))" @click="choose(model.op)">
              {{ model.label }}
              <span v-if="model.needsDownload"> · {{ !model.canDownload ? (inventoryPending ? t('Checking…') : t('Unavailable')) : model.state === 'error' ? t('Retry') : t('Download and use') }}</span>
            </button>
          </div>
        </div>
      </div>
      <div v-if="engine && downloading && subject" class="transfer">
        <TransferFill :percent="subject.progress * 100" />
        <span>{{ subject.name }} · {{ t('Downloading…') }}</span>
        <span class="transfer-status">{{ percent }}</span>
      </div>
      <div class="dictation-info">
        <div class="routine-info">
          <span v-if="!engine" class="routine-name">Fluid Speech Pro</span>
          <p v-if="android" class="hint">{{ t('{model} transcribes offline. Android handles unsupported languages.').replace('{model}', (selected ?? fluid).name) }}</p>
          <p v-else-if="local" class="hint">{{ t('{model} transcribes offline on your {device}. Your audio stays there. Apple handles unsupported languages and voice mode.').replace('{model}', local.name).replace('{device}', isPhone() ? 'iPhone' : 'iPad') }}</p>
          <p v-else-if="engine" class="hint">{{ t('Dictation runs on this device. Stop recording to insert the text at the cursor. Apple handles unsupported languages and voice mode.') }}</p>
          <p v-else class="hint">{{ t('Apple handles dictation by default. After this optional download (about 652 MB), Dictate automatically uses Fluid Speech Pro on this device for supported languages. Voice mode stays the same.') }}</p>
          <p v-if="languageNote" class="hint language-note" role="note">{{ languageNote }}</p>
          <p v-if="macSource && models.some(model => model.needsDownload && model.canDownload)" class="hint">{{ t('Download models from your connected Mac. They run on this device even when disconnected.') }}</p>
          <p v-if="!failed && missing" class="hint" role="status">
            <template v-if="models.length > 1">{{ missing.name }}: </template>{{ macSource ? modelMissingOnMac(macName) : t('Update the Ciaobot iOS app to download models from your Mac.') }}
          </p>
          <p v-if="mobile" class="hint"><template v-if="nano">{{ fluid.name }}: </template>FluidVoice · CC BY 4.0</p>
          <p v-if="nano" class="hint">{{ nano.name }}: {{ android ? 'Cohere · Apache 2.0' : 'Built by Cohere, quantized by FluidVoice · Apache 2.0' }}</p>
        </div>
      </div>
      <div v-for="model in removable" :key="model.id" class="dictation-info">
        <span v-if="engine" class="routine-name">{{ model.name }}<template v-if="model.state === 'installed'"> · {{ t('Installed') }}</template></span>
        <ModelRemoveButton :data-dictation-op="model.ops.remove" :aria-label="t('Remove {model}').replace('{model}', model.name)" :disabled="busy || changing" @click="run(model.ops.remove)" />
      </div>
      <div class="model-actions">
        <span v-if="failed" class="action-result --error" role="alert">{{ t('Could not update the dictation model. Check its status and try again.') }}</span>
        <span v-else-if="subject?.state === 'error'" class="action-result --error" role="alert">{{ subject.canDownload ? t('{model} is unavailable. Retry the download.').replace('{model}', subject.name) : t('Unavailable') }}</span>
        <span v-else-if="!engine || changing" role="status" :class="{ 'sr-only': engine && downloading }">
          <template v-if="fluid.state === 'checking'">{{ t('Checking…') }}</template>
          <template v-else-if="models.some(model => model.state === 'removing')">{{ t('Removing…') }}</template>
          <template v-else-if="downloading">{{ t('Downloading…') }} {{ percent }}</template>
          <template v-else>{{ fluid.state === 'installed' ? t('Installed') : t('Not installed') }}</template>
        </span>
        <button v-if="failed" class="btn-secondary btn-small" :disabled="!!busy" @click="refresh">{{ t('Check again') }}</button>
        <button v-else-if="missing && macSource" class="set-link set-link--quiet" :disabled="!!busy" @click="refresh">{{ t('Recheck') }}</button>
        <button v-if="showDownloadAction && subject" class="btn-secondary btn-small" :class="{ unavailable: !subject.canDownload }" :data-dictation-op="subject.ops.download" :disabled="!!busy || !subject.canDownload" @click="run(subject.ops.download)">
          {{ subject.state === 'error' ? t('Retry') : t('Download') }}
        </button>
        <button v-else-if="subject && downloading && subject.canCancel" class="btn-secondary btn-small" :data-dictation-op="subject.ops.cancel" :disabled="!!busy" @click="run(subject.ops.cancel)">{{ t('Cancel') }}</button>
      </div>
      <progress v-if="subject && downloading" :class="{ 'sr-only': engine }" :value="subject.progress" max="1" :aria-label="subject.name" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { onClickOutside, useEventListener } from '@vueuse/core'
import { formatLocale, locale, t } from '../../i18n'
import { modelMissingOnMac, type DictationHandler, type DictationModelStatus, type DictationOp, type DictationStatus } from '../../lib/voiceModels'
import { isIosClient, isPhone, nativeServerLabel } from '../../lib/pwaPlatform'
import { appleOnlyDictation } from '../../lib/voiceLanguages'
import SkeletonLoader from '../SkeletonLoader.vue'
import TransferFill from '../TransferFill.vue'
import ModelRemoveButton from './ModelRemoveButton.vue'

const props = defineProps<{ handler: DictationHandler; android?: boolean }>()
const system = props.android ? 'android' : 'apple'
const engine = ref<DictationStatus['engine']>()
const fluidStatus = ref<DictationModelStatus>({ state: 'checking', progress: 0 })
// Absent in apps from before Cohere Nano, which then offer Fluid Speech Pro only.
const nanoStatus = ref<DictationModelStatus>()
const macSource = ref(false)
// The iPhone is still asking its Mac which models it has.
const inventoryPending = ref(false)
const macName = ref('')
const mobile = computed(() => props.android || isIosClient() || macSource.value)
const catalog = {
  fluid: { name: 'Fluid Speech Pro', languages: '25 languages', size: props.android ? '801 MB' : '652 MB',
    ops: { download: 'download', cancel: 'cancel', remove: 'remove' } },
  nano: { name: 'Cohere Nano', languages: '14 languages', size: props.android ? '479 MB' : '532 MB',
    ops: { download: 'download-nano', cancel: 'cancel-nano', remove: 'remove-nano' } },
} as const

function view(id: keyof typeof catalog, status: DictationModelStatus) {
  const about = catalog[id]
  const needsDownload = status.state === 'absent' || status.state === 'error'
  const detail = status.state === 'installed' ? (mobile.value ? t('Installed') : t('On this Mac')) : about.size
  return {
    ...about, id, state: status.state, needsDownload,
    progress: Number.isFinite(status.progress) ? Math.max(0, Math.min(1, status.progress)) : 0,
    canRemove: status.state === 'installed' || (status.state === 'error' && status.canRemove === true),
    canCancel: status.canCancel !== false,
    // Older iOS handlers fetch directly from the vendor. Keep their removal path only.
    canDownload: props.android || !mobile.value || (macSource.value && status.available === true),
    op: (needsDownload ? about.ops.download : id) as DictationOp,
    label: `${about.name} · ${t(about.languages)} · ${detail}`,
  }
}
const fluid = computed(() => view('fluid', fluidStatus.value))
const nano = computed(() => nanoStatus.value && view('nano', nanoStatus.value))
const models = computed(() => nano.value ? [fluid.value, nano.value] : [fluid.value])
const selected = computed(() => models.value.find(model => model.id === engine.value))
const failed = ref(false)
const changing = computed(() => fluid.value.state === 'checking' || models.value.some(model => ['downloading', 'removing'].includes(model.state)))
/** The model the progress, error and download controls are about. */
const subject = computed(() => models.value.find(model => model.state === 'downloading') ??
  models.value.find(model => model.state === 'error') ?? (engine.value ? undefined : fluid.value))
const removable = computed(() => failed.value ? [] : models.value.filter(model => model.canRemove))
const missing = computed(() => inventoryPending.value ? undefined : models.value.find(model => model.needsDownload && !model.canDownload))
const local = computed(() => mobile.value ? selected.value ?? (!engine.value && fluid.value.state === 'installed' ? fluid.value : undefined) : undefined)
// Shown while a downloaded model is the choice but cannot take the interface language.
const languageNote = computed(() => {
  const model = selected.value ?? (engine.value ? undefined : fluid.value)
  if (props.android || model?.state !== 'installed' || !appleOnlyDictation[locale.value]) return ''
  const language = new Intl.DisplayNames(formatLocale.value, { type: 'language' }).of(locale.value) ?? locale.value
  return t('{model} doesn’t support {language}. Apple is used for it instead.').replace('{model}', model.name).replace('{language}', () => language)
})
const showDownloadAction = computed(() => {
  const model = subject.value
  return !failed.value && !!model && (engine.value ? model.state === 'error' && model.canDownload
    : model.needsDownload && (model.canDownload || macSource.value))
})
const downloading = computed(() => !failed.value && subject.value?.state === 'downloading')
const percent = computed(() => (subject.value?.progress ?? 0).toLocaleString(formatLocale.value, { style: 'percent' }))
const busy = ref(false)
const systemLabel = computed(() => `${props.android ? 'Android' : t('Apple Dictation')} · ${t('Built in')}`)
// An installed model stays selectable while the other one downloads.
const stuck = computed(() => changing.value && !models.value.some(model => model.state === 'installed'))
const locked = computed(() => busy.value || failed.value || stuck.value)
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
  if (busy.value || models.value.some(model => op === model.ops.download && !model.canDownload)) return
  const target = models.value.find(model => model.id === op)
  if ((op === system || target) && (!engine.value || engine.value === op ||
    !(target ? [target] : models.value).some(model => model.state === 'installed'))) return
  clearTimeout(poll)
  // A user action takes precedence over an outstanding progress read.
  const ticket = ++sequence
  busy.value = op !== 'status'
  try {
    const reply = await props.handler.postMessage({ op })
    if (ticket !== sequence) return
    const { engine: chosen, macSource: fromMac, inventoryPending: pending, nano: second, ...first } = reply
    engine.value = chosen
    macSource.value = fromMac === true
    inventoryPending.value = pending === true
    fluidStatus.value = first
    nanoStatus.value = second
    if (!chosen || stuck.value) open.value = false
    failed.value = false
    if (changing.value || pending) {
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
