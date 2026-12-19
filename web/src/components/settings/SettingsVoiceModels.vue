<template>
  <section v-if="available" id="voice-models" class="card" aria-labelledby="voice-models-title">
    <div class="settings-card-header settings-card-header--split">
      <div>
        <h2 id="voice-models-title" class="section-title">{{ t('Voice models') }}</h2>
        <p class="hint">{{ t('Choose a local voice for each language. English uses Gradium Phonon 31M by default.') }}</p>
      </div>
      <button v-if="!model || model.installed" class="set-link set-link--quiet" :disabled="!!busy" @click="run({ action: 'list' })">
        {{ busy === 'list' ? t('Checking…') : t('Recheck') }}
      </button>
    </div>
    <template v-if="library && model">
      <div class="setting-row">
        <div class="pickers">
          <label>{{ t('Language') }}
            <select v-model="filter" :aria-label="t('Filter by language')" class="routine-select" :disabled="!!busy">
              <option value="">{{ t('All languages') }}</option>
              <option v-for="code in languages" :key="code" :value="code">{{ name(code) }}</option>
            </select>
          </label>
          <label>{{ t('Model') }}
            <select :value="model.id" class="routine-select" :disabled="!!busy" @change="chosen = ($event.target as HTMLSelectElement).value">
              <option v-for="item in choices" :key="item.id" :value="item.id">
                {{ title(item.id) }} · {{ size(item.bytes) }}{{ item.installed ? ` · ${t('On this Mac')}` : '' }}
              </option>
            </select>
          </label>
        </div>
        <div class="model-info">
          <p class="hint">
            {{ model.id === includedModel ? t('Included · Apache 2.0') : t('CC BY-NC 4.0 · Noncommercial use only') }}
            <template v-if="model.installed"> · <a class="settings-help-link" :href="`https://huggingface.co/gradium/${model.id}`" target="_blank" rel="noopener noreferrer">{{ t('Model page') }}</a></template>
          </p>
          <p v-if="model.languages.length > 1" class="hint">{{ model.languages.map(name).join(', ') }}</p>
        </div>
      </div>
      <div v-if="language" class="setting-row voice-choice">
        <div v-if="!filter && model.languages.length > 1" class="controls">
          <label for="voice-target" class="routine-name">{{ t('Preview and use for') }}</label>
          <select id="voice-target" v-model="target" class="routine-select" :disabled="!!busy">
            <option v-for="code in model.languages" :key="code" :value="code">{{ name(code) }}</option>
          </select>
        </div>
        <div class="set-row-main" role="status">
          <p class="set-row-title">{{ t('{language} voice').replace('{language}', name(language)) }}</p>
          <p class="hint">{{ currentLabel }}</p>
        </div>
        <div v-if="model.installed || current !== 'default' || language === 'en'" class="controls">
          <template v-if="model.installed">
            <button v-if="busy === 'preview'" class="btn-secondary btn-small" @click="stopPreview">{{ t('Stop') }}</button>
            <button v-else class="btn-secondary btn-small" :disabled="!!busy" @click="run({ action: 'preview', model: model.id, language })">{{ t('Preview') }}</button>
            <button v-if="effective !== model.id" class="btn-primary btn-small" :disabled="!!busy" @click="select(model.id)">{{ t('Use for {language}').replace('{language}', name(language)) }}</button>
          </template>
          <button v-if="effective !== 'apple'" class="btn-secondary btn-small" :disabled="!!busy" @click="select('apple')">{{ t('Use Apple') }}</button>
          <button v-if="current !== 'default'" class="btn-secondary btn-small" :disabled="!!busy" @click="select('default')">{{ t('Restore default') }}</button>
          <button v-if="model.installed && model.id !== includedModel" class="set-link set-link--quiet" :disabled="!!busy" @click="remove(model)">{{ t('Remove') }}</button>
        </div>
      </div>
      <VoiceDownloadSteps
        v-if="!model.installed"
        :cli="library.cli"
        :location="library.cliLocation"
        :model="model.id"
        :busy="!!busy"
        :downloading="busy === 'download'"
        @recheck="run({ action: 'list' })"
        @terminal="run({ action: 'terminal' })"
        @download="run({ action: 'download', model: model.id })"
      />
      <p class="hint output-note">{{ t('Choosing Apple in Voice settings → Output overrides these choices.') }}</p>
    </template>
    <p v-else-if="library" class="hint">{{ t('No voice models available on this Mac.') }}</p>
    <p v-if="error" class="action-result --error" role="alert">{{ t(error) }}</p>
  </section>
</template>

<script setup lang="ts">
import { formatLocale, t } from '../../i18n'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { askConfirm } from '../../lib/confirm'
import { hasVoiceModels, includedModel, voiceRequest, type VoiceLibrary, type VoiceModel, type VoiceRequest } from '../../lib/voiceModels'
import VoiceDownloadSteps from './VoiceDownloadSteps.vue'

const available = hasVoiceModels()
const library = ref<VoiceLibrary>()
const busy = ref<VoiceRequest['action']>()
const error = ref('')
const filter = ref('')
const chosen = ref(includedModel)
const target = ref('')
const names = computed(() => new Intl.DisplayNames(formatLocale.value, { type: 'language' }))
const name = (code: string) => names.value.of(code) ?? code
const size = (bytes: number) => `${(bytes / 1e6).toLocaleString(formatLocale.value, { maximumFractionDigits: 1 })} MB`
function title(id: string) {
  const [, count, language, variant] = id.split('-')
  const label = language === 'multilingual' ? t('Multilingual') : name(language)
  return `Phonon ${count.toUpperCase()} · ${label}${variant === '9voices' ? ` · ${t('9 voices')}` : ''}`
}

const languages = computed(() => [...new Set(library.value?.models.flatMap(item => item.languages))]
  .sort((a, b) => name(a).localeCompare(name(b), formatLocale.value)))
const choices = computed(() => library.value?.models.filter(item => !filter.value || item.languages.includes(filter.value)) ?? [])
const model = computed(() => choices.value.find(item => item.id === chosen.value) ?? choices.value[0])
const language = computed(() => filter.value || (model.value?.languages.includes(target.value) ? target.value : model.value?.languages[0]))
const current = computed(() => library.value?.selections[language.value] ?? 'default')
const effective = computed(() => current.value === 'default'
  ? (language.value === 'en' ? includedModel : 'apple') : current.value)
const currentLabel = computed(() => {
  const label = effective.value === 'apple' ? 'Apple' : title(effective.value)
  return current.value === 'default' ? `${label} ${t('(default)')}` : label
})

async function run(request: VoiceRequest) {
  if (busy.value) return
  busy.value = request.action
  error.value = ''
  const result = await voiceRequest(request)
  if (result.library) library.value = result.library
  if (result.error) error.value = result.error
  busy.value = undefined
}

function select(id: string) {
  void run({ action: 'select', model: id, language: language.value })
}

async function remove(item: VoiceModel) {
  if (await askConfirm(t('Delete {model} from this Mac? This affects every language using it.').replace('{model}', () => title(item.id)), {
    title: t('Remove voice model?'), confirmLabel: t('Remove'), destructive: true,
  })) void run({ action: 'remove', model: item.id })
}

async function stopPreview() {
  if (busy.value !== 'preview') return
  const result = await voiceRequest({ action: 'stop' })
  if (result.error) error.value = result.error
}
watch([chosen, filter, target], () => { error.value = '' })
onMounted(() => { if (available) void run({ action: 'list' }) })
onUnmounted(stopPreview)
</script>

<style scoped>
.pickers, .controls, .voice-choice {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.setting-row.voice-choice { flex-direction: row; justify-content: space-between; }
.voice-choice > .controls:has(select) { flex-basis: 100%; }
.model-info {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-3);
  margin-top: var(--space-2);
}
.output-note { margin-top: var(--space-3); }
.pickers label {
  display: grid;
  gap: var(--space-1);
  min-width: 0;
  flex: 1 1 10rem;
  color: var(--fg);
  font-weight: 600;
  font-size: var(--text-base);
}
.pickers select { font-weight: 400; min-width: 0; }
.pickers label:last-child { flex: 2 1 19rem; }
.controls select { width: auto; max-width: 100%; }
</style>
