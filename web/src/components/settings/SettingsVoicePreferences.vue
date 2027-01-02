<template>
  <section v-if="available" id="voice-settings" class="card" aria-labelledby="voice-settings-title">
    <div class="settings-card-header">
      <h2 id="voice-settings-title" class="section-title">{{ t('Voice settings') }}</h2>
    </div>
    <div class="setting-row setting-row--inline setting-row--toggle">
      <span class="routine-name">{{ t('Spoken replies') }}</span>
      <SettingsSwitch :aria-label="t('Spoken replies')" :checked="sound" @toggle="sound = !sound" />
    </div>
    <div v-if="turns" class="setting-row setting-row--inline setting-row--toggle">
      <span class="routine-name">{{ t('Listen after replies') }}</span>
      <SettingsSwitch :aria-label="t('Listen after replies')" :checked="follow" @toggle="follow = !follow" />
    </div>
    <div v-if="output" class="setting-row setting-row--inline">
      <label class="routine-name" for="voice-output">{{ t('Model') }}</label>
      <div class="settings-control">
        <select id="voice-output" v-model="output" class="routine-select">
          <option value="phonon">{{ phononLabel }}</option>
          <option value="android">Android</option>
        </select>
      </div>
    </div>
    <div v-if="supportsAuto" class="setting-row setting-row--inline setting-row--toggle">
      <div class="setting-row-main">
        <p class="routine-name">{{ t('Send automatically (experimental)') }}</p>
        <p id="auto-send-hint" class="hint hint--compact">{{ t('In voice mode, a pause can send your message. Keep talking or choose Keep listening to cancel.') }}</p>
      </div>
      <SettingsSwitch :aria-label="t('Send automatically (experimental)')" aria-describedby="auto-send-hint"
        :checked="autoSend" @toggle="autoSend = !autoSend" />
    </div>
    <div class="setting-row setting-row--inline">
      <label class="routine-name" for="voice-language">{{ t('Language') }}</label>
      <div class="settings-control">
        <select id="voice-language" v-model="language" :aria-label="t('Language')" class="routine-select">
          <option v-for="(name, code) in languages" :key="code" :value="code">{{ t(name) }}</option>
        </select>
      </div>
    </div>
    <div class="setting-row setting-row--inline">
      <label class="routine-name" for="voice-rate">{{ t('Speech rate') }}</label>
      <div class="settings-control">
        <select id="voice-rate" :value="rate" :aria-label="t('Speech rate')" class="routine-select"
          @change="rate = Number(($event.target as HTMLSelectElement).value)">
          <option v-for="speed in rates" :key="speed" :value="speed">{{ speed }}×</option>
        </select>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { formatLocale, t } from '../../i18n'
import { useStorage } from '@vueuse/core'
import SettingsSwitch from './SettingsSwitch.vue'
import { hasAndroidPhonon, hasVoiceModels } from '../../lib/voiceModels'

const bridge = (globalThis as { webkit?: { messageHandlers?: { ciaoVoice?: unknown } } }).webkit?.messageHandlers?.ciaoVoice
const available = !!bridge
const turns = !!(globalThis as { ciaoVoiceTurns?: boolean }).ciaoVoiceTurns
const capabilities = globalThis as { ciaoManualVoice?: boolean; ciaoVoiceAutoSend?: boolean }
const supportsAuto = capabilities.ciaoManualVoice === true && capabilities.ciaoVoiceAutoSend === true
const autoSend = useStorage('ciao.voice.autoSend', false, undefined, { writeDefaults: false })
const library = hasVoiceModels()
const androidPhonon = hasAndroidPhonon()
const output = androidPhonon ? useStorage('ciao.voice.output', 'phonon', undefined, {
  serializer: { read: value => value === 'android' ? 'android' : 'phonon', write: value => value },
}) : undefined
const phononLabel = computed(() => {
  const english = new Intl.DisplayNames(formatLocale.value, { type: 'language' }).of('en')
  return `Phonon 31M · Toby (${english})`
})
const sound = useStorage('ciao.voice.sound', true)
const follow = useStorage('ciao.voice.follow', true)
const language = useStorage('ciao.voice.language', 'auto')
const rate = useStorage('ciao.voice.rate', 1)

const languages: Record<string, string> = {
  auto: library || androidPhonon ? 'Auto (detect reply language)' : 'Auto (device language)',
  'en-US': 'English (US)', 'it-IT': 'Italian', 'tr-TR': 'Turkish',
  'de-DE': 'German', 'fr-FR': 'French', 'es-ES': 'Spanish', 'en-GB': 'English (UK)',
  ...(library ? {
    'ar-SA': 'Arabic', 'nl-NL': 'Dutch', 'fi-FI': 'Finnish', 'hi-IN': 'Hindi', 'ja-JP': 'Japanese',
    'ko-KR': 'Korean', 'nb-NO': 'Norwegian', 'pl-PL': 'Polish', 'pt-BR': 'Portuguese', 'sv-SE': 'Swedish',
  } : {}),
}
const rates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
</script>

<style scoped>
.settings-control select { min-width: 10rem; max-width: 100%; }
</style>
