<script setup lang="ts">
import { t } from '../../i18n'
import { computed, nextTick, ref, useId, watch } from 'vue'
import { useProjectStore } from '../../stores/projects'
import DictationField from '../DictationField.vue'
import type { ChatAction, InputAnswers } from '../../lib/types'

const props = defineProps<{ chatId: string; action: ChatAction; disabled?: boolean; numbered?: boolean }>()
const emit = defineEmits<{ error: [string]; notice: [string]; pending: [boolean] }>()
const store = useProjectStore()
const streaming = computed(() => store.isChatStreaming(props.chatId))
const statusId = useId()
const answers = ref<InputAnswers>(Object.create(null))
const pending = ref(false)
const dictating = ref(false)
const formEl = ref<HTMLFormElement | null>(null)
const submitEl = ref<HTMLButtonElement | null>(null)
watch(() => props.action.revision, () => {
  const initial: InputAnswers = Object.create(null)
  for (const field of props.action.input?.fields ?? []) {
    if (field.kind === 'multi') initial[field.id] = []
  }
  answers.value = initial
}, { immediate: true })

async function submit() {
  if (dictating.value || pending.value || props.disabled || streaming.value || !props.action.input || !props.action.revision) return
  const normalized: InputAnswers = Object.create(null)
  for (const field of props.action.input.fields) {
    const value = answers.value[field.id]
    if (field.kind === 'multi') {
      const selected = Array.isArray(value) ? value : []
      const ordered = (field.choices ?? []).filter(c => selected.includes(c.id)).map(c => c.id)
      const min = field.min ?? (field.required ? 1 : 0)
      if (ordered.length < min || ordered.length > (field.max ?? field.choices?.length ?? 0)) {
        emit('error', t('Choose the required number of options for {field}.').replace('{field}', () => field.label))
        return
      }
      if (ordered.length) normalized[field.id] = ordered
    } else {
      const text = typeof value === 'string' ? value.trim() : ''
      if (field.required && !text) { emit('error', t('Complete {field}.').replace('{field}', () => field.label)); return }
      if (text) normalized[field.id] = text
    }
  }
  emit('error', '')
  emit('notice', '')
  if (formEl.value?.contains(document.activeElement)) formEl.value.focus()
  pending.value = true
  emit('pending', true)
  try {
    await store.answerChatAction(props.chatId, props.action.id, props.action.revision, normalized)
  } catch (e) {
    const status = (e as { status?: number })?.status
    emit('error', status === 409
      ? 'This request may have changed or the chat is busy. Check the current request and try again.'
      : 'Your answer could not be submitted. Check your answers and try again.')
  } finally {
    pending.value = false
    emit('pending', false)
    await nextTick()
    if (document.activeElement === formEl.value) submitEl.value?.focus()
  }
}
</script>

<template>
  <form v-if="action.input" ref="formEl" class="input-request" tabindex="-1" @submit.prevent="submit">
    <fieldset v-for="(field, fi) in action.input.fields" :key="field.id" :disabled="pending || disabled">
      <template v-if="field.kind === 'text'">
        <label :for="`${action.id}-${field.id}`">{{ field.label }}<span v-if="field.required" class="required">{{ t('(required)') }}</span></label>
        <DictationField :key="action.revision" @recording="dictating = $event">
          <input :id="`${action.id}-${field.id}`" v-model="answers[field.id]" type="text" maxlength="2000" :required="field.required">
        </DictationField>
      </template>
      <template v-else>
        <legend>{{ field.label }}<span v-if="field.required" class="required">{{ t('(required)') }}</span></legend>
        <label v-for="(choice, ci) in field.choices" :key="choice.id" class="input-choice">
          <span v-if="numbered && !fi && ci < 9" class="question-option-key" aria-hidden="true">{{ ci + 1 }}</span>
          <input v-if="field.kind === 'single'" v-model="answers[field.id]" type="radio" :name="`${action.id}-${field.id}`" :value="choice.id"
            :aria-keyshortcuts="numbered && !fi && ci < 9 ? String(ci + 1) : undefined">
          <input v-else v-model="answers[field.id]" type="checkbox" :value="choice.id"
            :aria-keyshortcuts="numbered && !fi && ci < 9 ? String(ci + 1) : undefined">
          {{ choice.label }}
        </label>
      </template>
    </fieldset>
    <p v-if="streaming" :id="statusId" class="input-request-status" role="status">{{ t('You can submit when this turn finishes.') }}</p>
    <button ref="submitEl" class="needs-you-btn needs-you-btn--primary" type="submit" :disabled="dictating || pending || disabled || streaming" :aria-describedby="streaming ? statusId : undefined">{{ pending ? t('Submitting…') : t('Submit answer') }}</button>
  </form>
</template>

<style scoped>
.input-request { display: grid; gap: 12px; flex: 1 1 100%; min-width: 0; }
fieldset { display: grid; gap: 8px; border: 0; padding: 0; margin: 0; min-width: 0; }
legend, label { color: var(--fg); overflow-wrap: anywhere; }
legend, label:not(.input-choice) { font-size: var(--text-sm); font-weight: 600; }
.required { margin-inline-start: .4em; color: var(--fg2); font-weight: 400; }
legend { margin-bottom: var(--space-1); }
.input-choice { display: flex; align-items: center; gap: var(--space-2); min-height: 44px; cursor: pointer; }
.input-choice input { flex: none; accent-color: var(--accent); }
input[type="text"] { width: 100%; min-width: 0; min-height: var(--touch); padding: var(--space-2) var(--space-3); color: var(--fg); background: var(--bg2); border: 1px solid var(--border-strong); border-radius: var(--radius); font: inherit; }
input[type="text"]:focus { border-color: var(--accent); }
.input-request button { justify-self: start; }
.input-request-status { margin: 0; color: var(--fg2); line-height: 1.5; }
</style>
