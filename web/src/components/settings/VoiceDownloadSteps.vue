<template>
  <div class="setting-row">
    <div class="step-line">
      <strong class="set-row-title">{{ t('Download from Hugging Face') }}</strong>
      <button v-if="cli !== 'ready'" class="btn-secondary btn-small" :disabled="busy" @click="emit('terminal')">{{ t('Open Terminal') }}</button>
    </div>
    <ol>
      <li v-if="cli === 'missing'">
        <strong>{{ t('Install the Hugging Face CLI') }}</strong>
        <p class="hint">{{ t('Run this command in Terminal.') }} <a class="settings-help-link" href="https://huggingface.co/docs/huggingface_hub/guides/cli" target="_blank" rel="noopener noreferrer">{{ t('Installation guide') }}</a></p>
        <div class="command">
          <code>{{ install }}</code>
          <button class="set-link" :aria-label="t('Copy install command')" @click="copy(install)">{{ copied === install ? t('Copied') : t('Copy') }}</button>
        </div>
      </li>
      <li v-if="cli !== 'ready'">
        <strong>{{ t('Sign in to Hugging Face') }}</strong>
        <p class="hint">{{ t('Create a') }} <a class="settings-help-link" href="https://huggingface.co/settings/tokens" target="_blank" rel="noopener noreferrer">{{ t('read token') }}</a>{{ t(', run this command, then paste the token only at the Terminal prompt.') }}</p>
        <div class="command">
          <code>{{ login }}</code>
          <button class="set-link" :aria-label="t('Copy login command')" @click="copy(login)">{{ copied === login ? t('Copied') : t('Copy') }}</button>
        </div>
        <p v-if="copyFailed" role="status">{{ t('Select and copy the command manually.') }}</p>
      </li>
      <li>
        <strong>{{ t('Accept the model terms') }}</strong>
        <p class="hint"><a class="settings-help-link" :href="`https://huggingface.co/gradium/${model}`" target="_blank" rel="noopener noreferrer">{{ t('Open {model}').replace('{model}', () => model) }}</a> {{ t('with the same account. Review the terms and click') }} <strong>Agree</strong> {{ t('if prompted.') }}</p>
      </li>
    </ol>
    <div class="step-line">
      <span class="hint" role="status">{{ t(status[cli]) }}</span>
      <button :class="cli === 'ready' ? 'btn-secondary' : 'btn-primary'" class="btn-small" :disabled="busy" @click="emit('recheck')">{{ t('Recheck') }}</button>
      <button v-if="cli === 'ready'" class="btn-primary btn-small" :disabled="busy" @click="emit('download')">
        {{ downloading ? t('Downloading…') : t('Download and use') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, ref } from 'vue'
import { writeClipboard } from '../../lib/codeCopy'
import type { VoiceLibrary } from '../../lib/voiceModels'

const props = defineProps<{ cli: NonNullable<VoiceLibrary['cli']>; location?: VoiceLibrary['cliLocation']; model: string; busy: boolean; downloading: boolean }>()
const emit = defineEmits<{ terminal: []; download: []; recheck: [] }>()
const status = { missing: 'After setup, recheck to enable the download.', login: 'Recheck after signing in.', ready: 'Saved login found. Download after accepting the terms.' }
// The standalone installer otherwise also installs an unrelated global agent skill.
const install = 'curl -LsSf https://hf.co/cli/install.sh | HF_CLI_BIN_DIR="$HOME/.hf-cli/bin" bash -s -- --exclude-skill --no-modify-path'
const paths = { standalone: '~/.hf-cli/bin/hf', local: '~/.local/bin/hf', hf: '~/.hf/bin/hf', brew: '/opt/homebrew/bin/hf', intel: '/usr/local/bin/hf' }
const login = computed(() => `${paths[props.location ?? 'standalone']} auth login`)
const copied = ref('')
const copyFailed = ref(false)

async function copy(command: string) {
  copyFailed.value = !await writeClipboard(command)
  copied.value = copyFailed.value ? '' : command
}
</script>

<style scoped>
ol { padding-inline-start: var(--space-5); margin: var(--space-4) 0; font-size: var(--text-base); }
li::marker { color: var(--fg2); font-weight: 600; }
li + li { margin-top: var(--space-4); }
li .hint { margin-top: var(--space-1); }
ol:has(> :only-child) { list-style: none; padding: 0; }
.step-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.step-line > :first-child { margin-right: auto; }
.command {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-1) var(--space-3);
  margin-top: var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
}
code, a { overflow-wrap: anywhere; }
code { user-select: text; font: var(--text-sm)/1.55 var(--font-mono); }
.command button { min-width: 6ch; }
@media (max-width: 520px) {
  .command { grid-template-columns: minmax(0, 1fr); gap: 0; padding-top: var(--space-2); }
  .command button { justify-self: end; }
}
</style>
