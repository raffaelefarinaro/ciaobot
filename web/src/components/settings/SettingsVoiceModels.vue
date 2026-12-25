<template>
  <section v-if="available" id="voice-models" class="card" aria-labelledby="voice-models-title">
    <div class="settings-card-header settings-card-header--split">
      <h2 id="voice-models-title" class="section-title">{{ t('Voice models') }}</h2>
      <button v-if="!library" class="set-link set-link--quiet" :disabled="!!busy" @click="run({ action: 'list' })">
        {{ busy === 'list' ? t('Checking…') : t('Recheck') }}
      </button>
    </div>
    <p v-if="library && !library.selectedModel" class="hint">{{ t('Update Ciaobot') }}</p>
    <template v-else-if="library">
      <div class="setting-row">
        <p v-if="mobile" class="hint source-info">{{ t('Download models from your connected Mac. They run on this device even when disconnected.') }}</p>
        <div class="picker">
          <label for="voice-model-picker">{{ t('Model') }}</label>
          <select id="voice-model-picker" v-model="chosen" :aria-label="t('Model')" class="routine-select" :disabled="!!busy" @change="choose">
            <option v-if="active === 'legacy'" disabled value="legacy">{{ t('Phonon · by language') }}</option>
            <option value="apple">Apple</option>
            <option v-for="item in library.models" :key="item.id" :value="item.id">
              {{ title(item.id) }}<template v-if="!mobile"> · {{ item.installed ? t('On this Mac') : size(item.bytes) }}</template>
            </option>
          </select>
        </div>
        <div v-if="model?.installed && (library.supportsVoicePicker || !mobile)" class="picker">
          <template v-if="library.supportsVoicePicker">
            <label for="voice-speaker-picker">{{ t('Voice') }}</label>
            <select id="voice-speaker-picker" class="routine-select" :value="selectedVoice" :disabled="!!busy || voices.length < 2" @change="chooseVoice">
              <option v-for="voice in voices" :key="voice.key" :value="voice.key" :data-model="voice.model" :data-voice="voice.voice">{{ voice.label }}</option>
            </select>
          </template>
          <template v-if="model?.installed && !mobile">
            <button v-if="busy === 'preview'" class="btn-secondary btn-small" @click="stopPreview">{{ t('Stop') }}</button>
            <button v-else class="btn-secondary btn-small" :disabled="!!busy" @click="run({ action: 'preview', model: model.id, language: model.languages[0] })">{{ t('Preview') }}</button>
          </template>
        </div>
        <p v-if="languageNote" class="hint language-note" role="note">{{ languageNote }}</p>
        <p v-if="moreVoices" class="hint voice-hint">{{ t('For more voices, choose {model}.').replace('{model}', () => title(moreVoices!.id)) }}</p>
        <div v-if="model" class="model-info">
          <p class="hint">
            <template v-if="mobile">{{ model.installed ? t('Installed') : t('Not installed') }} · {{ size(model.bytes) }} · </template>
            {{ model.id === includedModel ? t('Included · Apache 2.0') : t('CC BY-NC 4.0 · Noncommercial use only') }}
            <template v-if="model.installed && !mobile"> · <a class="settings-help-link" :href="`https://huggingface.co/gradium/${model.id}`" target="_blank" rel="noopener noreferrer">{{ t('Model page') }}</a></template>
          </p>
          <ModelRemoveButton v-if="model.installed && model.id !== includedModel" :data-voice-op="mobile ? 'remove' : undefined" :data-model="mobile ? model.id : undefined" :disabled="!!busy" @click="remove(model)" />
        </div>
      </div>
      <div v-if="mobile && model && !model.installed" class="setting-row">
        <p v-if="!canDownload && !error" class="hint" role="status">{{ modelMissingOnMac(macName) }}</p>
        <template v-if="progress !== undefined">
          <div class="transfer" role="progressbar" :aria-label="title(model.id)" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.round(progress * 100)">
            <TransferFill :percent="progress * 100" />
            <span>{{ title(model.id) }}<small>{{ t('Downloading…') }}</small></span>
            <span class="transfer-status">{{ percent }}</span>
          </div>
          <button class="btn-secondary btn-small" data-voice-cancel :disabled="cancelling" @click="cancelDownload">{{ t('Cancel') }}</button>
        </template>
        <div v-else class="model-info">
          <button class="btn-primary btn-small" data-voice-op="download" :data-model="model.id" :disabled="!!busy || !canDownload" @click="run({ action: 'download', model: model.id })">
            {{ busy === 'download' ? t('Downloading…') : t('Download and use') }}
          </button>
          <button class="set-link set-link--quiet" :disabled="!!busy" @click="run({ action: 'list' })">{{ busy === 'list' ? t('Checking…') : t('Recheck') }}</button>
        </div>
      </div>
      <VoiceDownloadSteps
        v-else-if="model && !model.installed && library.cli"
        :cli="library.cli"
        :location="library.cliLocation"
        :model="model.id"
        :busy="!!busy"
        :downloading="busy === 'download'"
        @recheck="run({ action: 'list' })"
        @terminal="run({ action: 'terminal' })"
        @download="run({ action: 'download', model: model.id })"
      />
    </template>
    <p v-if="error" class="action-result --error" role="alert">{{ t(error) }}</p>
    <button v-if="mobile && library && error && (!model || model.installed)" class="set-link set-link--quiet" :disabled="!!busy" @click="run({ action: 'list' })">{{ t('Recheck') }}</button>
  </section>
</template>

<script setup lang="ts">
import { formatLocale, locale, t } from '../../i18n'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useStorage } from '@vueuse/core'
import { askConfirm } from '../../lib/confirm'
import { isIosClient, nativeServerLabel } from '../../lib/pwaPlatform'
import { hasVoiceModels, includedModel, modelMissingOnMac, onVoiceDownload, voiceRequest, type VoiceLibrary, type VoiceModel, type VoiceRequest } from '../../lib/voiceModels'
import TransferFill from '../TransferFill.vue'
import ModelRemoveButton from './ModelRemoveButton.vue'
import VoiceDownloadSteps from './VoiceDownloadSteps.vue'

const available = hasVoiceModels()
const library = ref<VoiceLibrary>()
const macName = ref('')
const mobile = computed(() => isIosClient() || library.value?.macSource === true)
const busy = ref<VoiceRequest['action']>()
const error = ref('')
// Set only while the iOS app reports a transfer to this page.
const progress = ref<number>()
const cancelling = ref(false)
const percent = computed(() => (progress.value ?? 0).toLocaleString(formatLocale.value, { style: 'percent' }))
const output = useStorage('ciao.voice.output', 'phonon')
const chosen = ref(includedModel)
const names = computed(() => new Intl.DisplayNames(formatLocale.value, { type: 'language' }))
const name = (code: string) => names.value.of(code) ?? code
const size = (bytes: number) => `${(bytes / 1e6).toLocaleString(formatLocale.value, { maximumFractionDigits: 1 })} MB`
function title(id: string) {
  const [, count, language, variant] = id.split('-')
  const label = language === 'multilingual' ? t('Multilingual') : name(language)
  return `Phonon ${count.toUpperCase()} · ${label}${variant === '9voices' ? ` · ${t('9 voices')}` : ''}`
}

const model = computed(() => library.value?.models.find(item => item.id === chosen.value))
const voices = computed(() => {
  const item = model.value
  if (!item?.installed) return []
  const names = item.voices?.length ? item.voices : [undefined]
  return names.map(voice => ({
    // Both native gesture handlers verify this exact tuple against the option dataset.
    key: JSON.stringify([item.id, voice]),
    model: item.id,
    voice,
    label: voice ?? (item.id === includedModel ? 'Toby' : t('Default')),
  }))
})
const selectedVoice = computed(() =>
  voices.value.find(choice => choice.voice === model.value?.selectedVoice)?.key ?? voices.value[0]?.key ?? '')
const moreVoices = computed(() => library.value?.supportsVoicePicker && voices.value.length === 1
  && model.value?.languages.includes('en')
  ? library.value.models.find(item => item.id.endsWith('-9voices') && item.id !== chosen.value)
  : undefined)
const languageNote = computed(() => !model.value || model.value.languages.includes(locale.value) ? ''
  : t('{model} doesn’t support {language}. Apple is used for it instead.').replace('{model}', () => title(model.value!.id)).replace('{language}', () => name(locale.value)))
async function chooseVoice(event: Event) {
  const picker = event.target as HTMLSelectElement
  const choice = voices.value.find(item => item.key === picker.value)
  if (choice) await run({ action: 'choose', model: choice.model, ...(choice.voice ? { voice: choice.voice } : {}) })
  picker.value = selectedVoice.value
}
const canDownload = computed(() => library.value?.macSource === true && model.value?.available === true)
const active = computed(() => !library.value?.hasGlobalChoice && output.value === 'apple'
  ? 'apple' : library.value?.selectedModel ?? includedModel)

function choose() {
  error.value = ''
  if (chosen.value === 'apple' || model.value?.installed) {
    void run({ action: 'choose', model: chosen.value })
  }
}

async function run(request: VoiceRequest) {
  if (busy.value) return
  busy.value = request.action
  error.value = ''
  const pendingDownload = model.value?.installed === false
  const result = await voiceRequest(request)
  if (result.library) library.value = result.library
  if (result.error) error.value = result.error
  if (!result.error && !result.cancelled && (request.action === 'choose' || request.action === 'download')) {
    // Let the native library handle Apple too, clearing any old chat override.
    output.value = 'phonon'
  }
  if (request.action === 'choose' || request.action === 'remove' ||
      (request.action === 'download' && !result.error && !result.cancelled) ||
      (request.action === 'list' && !pendingDownload)) chosen.value = active.value
  busy.value = undefined
  progress.value = undefined
  cancelling.value = false
}

async function remove(item: VoiceModel) {
  // iOS consumes this exact tap and presents its own native confirmation.
  if (mobile.value || await askConfirm(t('Delete {model} from this Mac? This affects every language using it.').replace('{model}', () => title(item.id)), {
    title: t('Remove voice model?'), confirmLabel: t('Remove'), destructive: true,
  })) void run({ action: 'remove', model: item.id })
}

// The download request itself reports the outcome; this only asks the app to stop.
async function cancelDownload() {
  cancelling.value = true
  await voiceRequest({ action: 'cancel' })
}

async function stopPreview() {
  if (busy.value !== 'preview') return
  const result = await voiceRequest({ action: 'stop' })
  if (result.error) error.value = result.error
}
onMounted(() => { if (available) void run({ action: 'list' }) })
onMounted(async () => { macName.value = await nativeServerLabel() })
onUnmounted(stopPreview)
onUnmounted(onVoiceDownload(fraction => {
  if (busy.value !== 'download' || !Number.isFinite(fraction)) return false
  progress.value = Math.max(0, Math.min(1, fraction))
  return true
}))
</script>

<style scoped>
[aria-labelledby="voice-models-title"] :deep(button) { scroll-margin-block: var(--space-2); }
.picker {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.picker + .picker { margin-top: var(--space-3); }
.picker label { flex: 0 0 5rem; font-weight: 500; }
.picker select { flex: 1 1 16rem; min-width: 0; max-width: 100%; min-height: var(--touch); }
.picker button.btn-secondary.btn-small { min-height: var(--touch); }
.source-info { margin-bottom: var(--space-2); }
/* Same card as the Fluid Speech Pro download above it. */
.transfer {
  position: relative;
  isolation: isolate;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--upload-mint);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg);
}
.transfer small { display: block; margin-top: var(--space-1); font-size: var(--text-sm); }
.transfer .upload-water { border-radius: inherit; }
.transfer-status { margin-inline-start: auto; font-variant-numeric: tabular-nums; font-weight: 600; }
.voice-hint { margin-top: var(--space-2); }
.model-info {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-3);
  margin-top: var(--space-2);
}
</style>
