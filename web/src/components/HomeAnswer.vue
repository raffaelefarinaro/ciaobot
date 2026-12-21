<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { t } from '@/i18n'
import { questionAnswerIsValid } from '../lib/chatQuestions'
import { actionCopy } from '../lib/chatActions'
import { useProjectStore } from '../stores/projects'

const RequestInputBody = defineAsyncComponent(() => import('./needs-you/RequestInputBody.vue'))
const props = defineProps<{ chatId: string }>()
const store = useProjectStore()
const actions = computed(() => store.chatActions[props.chatId] ?? [])
const review = computed(() => actions.value.map(action => {
  const title = actionCopy(action)?.title
  return action.input?.question || (title && t(title))
}).filter(Boolean).join(' · '))
const request = computed(() => {
  const [action] = actions.value
  if (actions.value.length === 1 && action.kind === 'request_input' && action.input
    && action.state === 'open' && action.revision && !store.chatNeedsInput(props.chatId)) return action
  return null
})
const question = computed(() => {
  const qs = store.activeQuestions[props.chatId]
  if (qs?.length !== 1 || actions.value.length || store.pendingPermissions[props.chatId]?.length) return null
  const [q] = qs
  if (q.requestId && !q.stale && !q.isSecret && !q.multiSelect && !q.when?.length
    && (!q.type || ['single', 'select', 'string', 'text'].includes(q.type))
    && (q.options.length || q.allowOther) && store.canAnswerHere(props.chatId)) return q
  return null
})
const selected = ref('')
const custom = ref('')
const error = ref('')
watch(request, () => { error.value = '' })
watch(question, () => { selected.value = custom.value = '' }, { flush: 'sync' })
const submission = computed(() => {
  const result = store.questionSubmissions[props.chatId]
  const active = store.activeQuestions[props.chatId]?.[0]
  if (result && active && result.requestId === active.requestId && result.sessionId === (active.sessionId || '')) return result
  return null
})
const valid = computed(() => question.value && (selected.value || custom.value.trim())
  && questionAnswerIsValid(question.value, {
    selected: new Set(selected.value ? [selected.value] : []), other: custom.value,
  }))
function send() {
  const q = question.value
  if (!q || !valid.value || submission.value?.pending || !store.canAnswerHere(props.chatId)) return
  store.respondQuestion(props.chatId, q.requestId, { [q.id]: [selected.value || custom.value.trim()] }, 'reply', q.sessionId, 'home')
}
</script>

<template>
  <div v-if="request" class="structured" @keydown.stop>
    <strong>{{ request.input?.question }}</strong>
    <RequestInputBody :key="request.id" :chat-id="chatId" :action="request" @error="error = $event" />
    <p v-if="error" role="alert">{{ t(error) }}</p>
  </div>
  <button v-else-if="review" class="btn-small review" @click="store.switchChat(chatId)">{{ review }} · {{ t('Open chat') }}</button>
  <div v-else-if="submission?.home && submission.error && !submission.retryable" class="answers">
    <span role="alert">{{ t(submission.error) }}</span>
    <button class="btn-small" @click="store.switchChat(chatId)">{{ t('Open chat') }}</button>
  </div>
  <button v-else-if="store.activeQuestions[chatId]?.length && (!question || submission?.queued)"
    class="btn-small review" @click="store.switchChat(chatId)">{{ t('Open chat') }}</button>
  <div v-else-if="question" class="answers" role="group" :aria-label="question.question" @keydown.stop>
    <button v-for="option in question.options" :key="option.value ?? option.label"
      class="btn-small" :disabled="submission?.pending" :aria-pressed="selected === (option.value ?? option.label)"
      @click="selected = option.value ?? option.label; custom = ''">
      {{ option.label }}<span v-if="option.description"> · {{ option.description }}</span>
    </button>
    <input v-if="question.allowOther" v-model="custom" :disabled="submission?.pending"
      :placeholder="t('Other (free text)')" :aria-label="t('Other (free text)')" @input="selected = ''">
    <button class="btn-small btn-primary" :disabled="!valid || submission?.pending" @click="send">{{ t('Send answer') }}</button>
    <span v-if="submission?.error" role="alert">{{ t(submission.error) }}</span>
  </div>
</template>

<style scoped>
.answers { display: flex; flex-wrap: wrap; gap: var(--space-2); padding-block: var(--space-2); }
.structured { display: grid; gap: var(--space-2); padding-block: var(--space-2); overflow-wrap: anywhere; }
.structured :deep(button[type=submit]) { min-height: var(--touch); padding: var(--space-2); border: 0; border-radius: var(--radius); background: var(--accent); color: var(--on-accent); font: inherit; cursor: pointer; }
.structured :deep(button:disabled) { opacity: .6; cursor: default; }
.review { justify-self: start; min-height: var(--touch); max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.answers > * { min-height: var(--touch); max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
input { min-width: 0; flex: 1 1 12rem; background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: var(--radius); padding: var(--space-2); font: inherit; }
button[aria-pressed=true] { border-color: var(--accent); color: var(--accent); }
</style>
