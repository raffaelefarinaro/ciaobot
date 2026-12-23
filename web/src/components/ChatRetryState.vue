<script setup lang="ts">
import { t } from '../i18n'
/**
 * The retry half of a failed turn's error card: when the next try is due, how
 * many have run, and the three things the reader can do about it. It draws
 * inside InjectedPromptCard's actions slot so the failure, its retry state and
 * its actions read as one card.
 */
import { computed } from 'vue'
import ProviderSignInHint from './ProviderSignInHint.vue'
import { isProviderAuthError } from '../lib/errorAttribution'
import { formatTime } from '../lib/time'
import type { ChatRetryInfo } from '../lib/types'

const props = defineProps<{
  retry: ChatRetryInfo
  provider: string
  streaming: boolean
  recoveryReady: boolean
  chatId?: string
  /** The failure this card carries has no known fix of its own, so a diagnosis chat is offered. */
  canFix?: boolean
}>()
defineEmits<{ (e: 'continue'): void; (e: 'try-now'): void; (e: 'stop'): void; (e: 'fix'): void }>()

const title = computed(() => {
  if (props.retry.manual_only) return t('Waiting for you to retry this draft')
  if (isProviderAuthError(props.retry.last_error)) return t('Signed out — retrying this turn')
  if (props.retry.kind === 'quota') return t('Retrying this turn')
  const seconds = props.retry.interval_seconds || 0
  if (seconds && seconds < 3600) return t('Retrying this turn shortly')
  return t('Retrying this turn every hour')
})

function clock(iso?: string): string {
  const d = new Date(iso || '')
  return Number.isNaN(d.getTime()) ? '' : formatTime(d.toISOString())
}
const nextTry = computed(() => clock(props.retry.next_at))
// Names the run, so a new failure is not taken for the one a retry just cleared.
const failure = computed(() => {
  const time = clock(props.retry.failed_at)
  if (!time) return ''
  return props.retry.loop_run
    ? t('Loop run {n} failed at {time}').replace('{n}', String(props.retry.loop_run)).replace('{time}', time)
    : t('Failed at {time}').replace('{time}', time)
})
</script>

<template>
  <div class="retry-state">
    <div class="retry-state-text">
      <div class="retry-state-title">{{ title }}</div>
      <div v-if="failure" class="retry-state-meta">{{ failure }}</div>
      <div class="retry-state-meta">
        <span v-if="nextTry">{{ t('Next try {time}').replace('{time}', nextTry) }}</span>
        <span v-if="retry.attempts"> · {{ retry.attempts === 1 ? t('1 attempt') : t('{n} attempts').replace('{n}', String(retry.attempts)) }}</span>
      </div>
    </div>
    <div class="retry-state-actions">
      <button v-if="retry.mode === 'continue_recovery'" type="button" class="btn-small" :disabled="streaming || !recoveryReady" @click="$emit('continue')">{{ t('Continue with...') }}</button>
      <button type="button" class="btn-small" :disabled="streaming || (retry.mode === 'continue_recovery' ? !recoveryReady : !retry.schedule_id)" @click="$emit('try-now')">{{ retry.manual_only ? t('Retry now') : retry.mode === 'continue_recovery' ? t('Try now') : t('Run scheduled prompt') }}</button>
      <button type="button" class="btn-small" :disabled="retry.mode !== 'continue_recovery' && !retry.schedule_id" @click="$emit('stop')">{{ t('Stop trying') }}</button>
      <button v-if="canFix" type="button" class="retry-state-fix" @click="$emit('fix')">{{ t('Fix this error') }}</button>
    </div>
    <p v-if="retry.mode !== 'continue_recovery' && !retry.schedule_id" class="retry-state-meta">{{ t('Running or stopping this schedule is unavailable until its identity can be verified. It may still run at the scheduled time.') }}</p>
    <p v-if="retry.mode === 'continue_recovery' && !recoveryReady" class="retry-state-meta">{{ t('Continue is unavailable until this failure and its history are verified. The schedule may still run.') }}</p>
    <ProviderSignInHint
      v-if="isProviderAuthError(retry.last_error)"
      :provider="provider"
      :action-label="t('Try now')"
      :action-disabled="streaming || (retry.mode === 'continue_recovery' ? !recoveryReady : !retry.schedule_id)"
      :chat-id="chatId"
      @action="$emit('try-now')"
    />
  </div>
</template>

<style scoped>
.retry-state { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; }
.retry-state-title { color: var(--fg); font-size: var(--text-sm); font-weight: 600; }
.retry-state-meta { color: var(--fg2); font-size: var(--text-xs); margin-top: var(--space-1); }
.retry-state-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
/* Quiet: the retry actions lead; this is the way out for an error nothing retries away. */
.retry-state-fix {
  background: none; border: 0; padding: var(--space-1) var(--space-2);
  color: var(--fg2); font: inherit; font-size: var(--text-xs);
  text-decoration: underline; text-underline-offset: 3px; cursor: pointer;
  border-radius: var(--radius);
}
.retry-state-fix:hover { color: var(--fg); }
@media (pointer: coarse) {
  .retry-state-actions .btn-small, .retry-state-fix { min-height: var(--touch); }
}
</style>
