<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { t } from '../i18n'
import { artifactAnswers } from '../lib/artifactAnswer'
import { useProjectStore } from '../stores/projects'

const props = defineProps<{ chatId: string; frame?: HTMLIFrameElement }>()
const emit = defineEmits<{ progress: [status: string] }>()
const store = useProjectStore()
const group = useId()
const review = ref<{
  id: string
  revision: string
  schema: string
  direct: boolean
  values: (string | string[])[]
}>()
const pending = ref(false)
defineExpose({ reviewing: computed(() => !!review.value || pending.value) })
const failure = ref('')
const submitted = new Set<string>()
const modePending = computed(() => !!store.pendingChatModeWrites[props.chatId])
const streaming = computed(() => store.isChatStreaming(props.chatId))
const blocked = computed(() => pending.value || modePending.value || streaming.value)

function lookup(id: unknown, revision: unknown) {
  const chatId = props.chatId
  if (!props.frame?.contentWindow || !chatId || store.activeChatId !== chatId ||
      typeof id !== 'string' || !id || typeof revision !== 'string' || !revision) return
  const chat = store.chatById(chatId)
  if (!chat || chat.archived || chat.local === false || store.chatNeedsInput(chatId)) return
  const action = store.chatActions[chatId]?.find(a => a.id === id)
  if (action?.kind !== 'request_input' || action.state !== 'open' || action.revision !== revision ||
      !action.input?.fields.length || submitted.has(JSON.stringify([chatId, id, revision]))) return
  return action.input
}

const input = computed(() => {
  const draft = review.value
  if (!draft) return undefined
  const live = lookup(draft.id, draft.revision)
  return live && JSON.stringify(live) === draft.schema ? live : undefined
})
const answers = computed(() => {
  if (!input.value || !review.value || review.value.direct) return null
  const values = review.value.values
  return artifactAnswers(input.value, Object.fromEntries(input.value.fields.map((f, i) => [f.id, values[i]])))
})

function reset() {
  review.value = undefined
  failure.value = ''
}
watch([() => props.frame, () => props.chatId], reset, { flush: 'sync' })
watch(input, live => { if (!live) reset() }, { flush: 'sync' })

function receive(event: MessageEvent) {
  const win = props.frame?.contentWindow
  if (!win || event.source !== win || event.origin !== 'null') return
  const data = event.data
  const direct = data?.type === 'ciao:choices'
  if (!direct && data?.type !== 'ciao:answer') return
  // A second message cannot replace what the user is editing or about to click.
  if (review.value || pending.value) return emit('progress', 'unavailable')
  const live = lookup(data.actionId, data.revision)
  if (!live) return emit('progress', 'unavailable')
  if (direct && (live.fields.length !== 1 || live.fields[0]?.kind !== 'single' ||
      !live.fields[0].choices?.length)) return emit('progress', 'error')
  const initial = direct ? null : artifactAnswers(live, data.answers)
  if (!direct && !initial) return emit('progress', 'error')
  review.value = {
    id: data.actionId, revision: data.revision, schema: JSON.stringify(live), direct,
    values: live.fields.map(f => initial?.[f.id] ?? (f.kind === 'multi' ? [] : '')),
  }
  emit('progress', 'review')
}

async function send(event: MouseEvent, choice?: string) {
  const draft = review.value
  if (!event.isTrusted || blocked.value || !draft || draft.direct !== (choice !== undefined)) return
  const live = lookup(draft.id, draft.revision)
  if (!live || JSON.stringify(live) !== draft.schema) return
  const payload = choice === undefined ? answers.value : artifactAnswers(live, { [live.fields[0]!.id]: choice })
  if (!payload) return
  const { chatId, frame } = props
  pending.value = true
  failure.value = ''
  try {
    await store.answerChatAction(chatId, draft.id, draft.revision, payload)
    submitted.add(JSON.stringify([chatId, draft.id, draft.revision]))
    if (props.chatId !== chatId || props.frame !== frame) return
    reset()
    emit('progress', 'accepted')
  } catch (error) {
    if (props.chatId !== chatId || props.frame !== frame) return
    failure.value = (error as { status?: number })?.status === 409
      ? t('This request may have changed or the chat is busy. Check the current request and try again.')
      : t('Your answer could not be submitted. Check your answers and try again.')
    emit('progress', 'error')
  } finally {
    pending.value = false
  }
}

function cancel() {
  if (pending.value) return
  reset()
  emit('progress', 'cancelled')
}
onMounted(() => window.addEventListener('message', receive))
onBeforeUnmount(() => window.removeEventListener('message', receive))
</script>

<template>
  <section v-if="review && input" class="artifact-answer" @keydown.esc.stop="cancel">
    <strong>{{ input.question }}</strong>
    <fieldset v-for="(field, i) in input.fields" :key="field.id" :disabled="pending">
      <legend>{{ field.label }} <span v-if="field.required && !review.direct">{{ t('(required)') }}</span></legend>
      <div v-if="review.direct" class="actions">
        <button v-for="choice in field.choices" :key="choice.id" type="button" class="btn-primary"
          :disabled="blocked" @click="send($event, choice.id)"
        >{{ t('Send: {choice}').replace('{choice}', () => choice.label) }}</button>
      </div>
      <textarea v-else-if="field.kind === 'text'" v-model="review.values[i]" rows="3"
        :aria-label="field.label" :required="field.required" maxlength="4000" />
      <template v-else>
        <label v-for="choice in field.choices" :key="choice.id">
          <input v-if="field.kind === 'single'" v-model="review.values[i]" type="radio"
            :name="`${group}-${i}`" :value="choice.id">
          <input v-else v-model="review.values[i]" type="checkbox" :value="choice.id">
          {{ choice.label }}
        </label>
        <button v-if="field.kind === 'single' && !field.required" type="button" class="btn-small"
          @click="review.values[i] = ''">{{ t('Reset') }}</button>
      </template>
    </fieldset>
    <span v-if="modePending" role="status">{{ t('Wait for the permission mode to save') }}</span>
    <span v-else-if="streaming" role="status">{{ t('You can submit when this turn finishes.') }}</span>
    <span v-else-if="!review.direct && !answers" role="status">{{ t('Check the required fields and selection limits. Use up to 2,000 printable characters per text answer.') }}</span>
    <span v-else-if="failure" role="alert">{{ failure }}</span>
    <div class="actions">
      <button type="button" class="btn-small" :disabled="pending" @click="cancel">{{ t('Cancel') }}</button>
      <button v-if="!review.direct" type="button" class="btn-primary" :disabled="blocked || !answers"
        @click="send($event)">{{ pending ? t('Submitting…') : t('Send answers') }}</button>
    </div>
  </section>
</template>

<style scoped>
.artifact-answer {
  display: grid; gap: 8px; flex: 0 1 auto; max-height: 45%; overflow: auto; overflow-wrap: anywhere;
  padding: var(--space-2) var(--space-3); color: var(--fg); font-size: var(--text-sm); border-top: 1px solid var(--border);
}
fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
legend, strong, label, button { white-space: pre-wrap; }
.actions, label { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
button, label { min-height: 44px; max-width: 100%; }
textarea {
  width: 100%; box-sizing: border-box; min-height: 5em; font: inherit; font-size: max(16px, var(--text-base));
  color: inherit; padding: var(--space-2) var(--space-3); background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
</style>
