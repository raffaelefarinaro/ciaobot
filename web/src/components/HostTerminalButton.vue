<script setup lang="ts">
import { t } from '../i18n'
import { computed, onMounted, ref } from 'vue'
import { useHostTerminal } from '../composables/useHostTerminal'
import { apiErrorMessage, errorPayload } from '../lib/errorMessage'
import type { HostTerminalAction } from '../lib/types'

const props = withDefaults(
  defineProps<{
    action?: HostTerminalAction
    chatId?: string
    projectId?: string
    label?: string
    ariaLabel?: string
    variant?: 'link' | 'small'
    safeErrors?: boolean
  }>(),
  { variant: 'link' },
)

// An update action answers 409 not_applicable when the CLI is already current;
// the parent's notice is stale, so it re-reads rather than leave the button there.
const emit = defineEmits<{ (e: 'not-applicable'): void }>()

const { available, canRun, ensureCapabilities, runAction, openFolder } = useHostTerminal()

const pending = ref(false)
const done = ref('')
const error = ref('')

const visible = computed(() => (props.action ? canRun(props.action) : available.value))
const resolvedLabel = computed(() => props.label ?? (props.action ? t('Run in Terminal') : t('Open in Terminal')))

onMounted(ensureCapabilities)

function safeTerminalError(reason: unknown): string {
  switch (reason) {
    case 'not_on_host': return t('Opening a terminal is only available on the computer running Ciaobot.')
    case 'unavailable_headless': return t('Ciaobot cannot open a terminal without a desktop session.')
    case 'no_terminal_found': return t('No supported terminal app was found on the computer running Ciaobot.')
    case 'unsupported_platform': return t('Opening a terminal is not supported on this operating system.')
    case 'not_applicable': return t('This update is no longer needed.')
    default: return t('Could not open a terminal. Please try again.')
  }
}

async function launch() {
  error.value = ''
  done.value = ''
  pending.value = true
  try {
    const result = props.action
      ? await runAction(props.action)
      : await openFolder({ chatId: props.chatId, projectId: props.projectId })
    done.value = result.launched
  } catch (e) {
    const reason = errorPayload(e)?.reason
    error.value = props.safeErrors ? safeTerminalError(reason) : apiErrorMessage(e, t('Could not open a terminal.'))
    if (reason === 'not_applicable') emit('not-applicable')
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <span v-if="visible" class="host-terminal">
    <button
      type="button"
      :class="variant === 'small' ? 'btn-small' : 'host-terminal-link'"
      :disabled="pending"
      :aria-busy="pending"
      :aria-label="ariaLabel"
      @click="launch"
    >{{ pending ? t('Opening…') : resolvedLabel }}</button>
    <span v-if="done" class="host-terminal-status" role="status">{{ t('Opened in {app}').replace('{app}', () => done) }}</span>
    <span v-if="error" class="host-terminal-error" role="alert">{{ error }}</span>
  </span>
</template>

<style scoped>
.host-terminal-link {
  display: inline;
  padding: 0;
  border: 0;
  background: none;
  color: var(--fg);
  font: inherit;
  text-decoration: underline;
  text-decoration-color: var(--border-strong);
  text-underline-offset: 2px;
  cursor: pointer;
}
.host-terminal-link:hover { text-decoration-color: currentColor; }
.host-terminal-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-sm); }
.host-terminal { display: inline-flex; flex-direction: column; align-items: flex-start; gap: var(--space-1); }
.host-terminal-status,
.host-terminal-error { display: block; font-size: var(--text-sm); line-height: 1.4; }
.host-terminal-status { color: var(--fg3); }
.host-terminal-error { color: var(--error-text); }
@media (pointer: coarse) {
  .host-terminal button { min-height: var(--touch); min-width: var(--touch); }
}
</style>
