<script lang="ts">
export type QuestionDraft = { choice: string; comment: string; error: string; busy: boolean }
</script>

<script setup lang="ts">
import { t } from '../i18n'
import DictationField from './DictationField.vue'
import { computed, reactive, ref, toRefs, useId } from 'vue'

interface Answer {
  choiceId: string
  comment: string
}

const props = withDefaults(defineProps<{
  question: string
  choices?: { id: string; label: string }[]
  sources?: { path: string; label: string }[]
  titleId?: string
  drafts?: Map<string, QuestionDraft>
  draftKey?: string
  answer?: Answer
  sourceChanged?: boolean
  submit: (answer: Answer) => Promise<void>
  discuss?: () => Promise<void>
}>(), { choices: () => [], sources: () => [] })
const emit = defineEmits<{ openSource: [path: string] }>()
const id = useId()
// The panel owns these drafts for its lifetime. Reopening a row also
// restores an in-flight send, so it cannot be submitted a second time.
const draft = (props.draftKey && props.drafts?.get(props.draftKey))
  || reactive({ choice: '', comment: '', error: '', busy: false })
if (props.draftKey && !props.answer) props.drafts?.set(props.draftKey, draft)
const { choice, comment, busy, error } = toRefs(draft)
const sent = ref<Answer>()
const openingChat = ref(false)
const recorded = computed(() => props.answer ?? sent.value)
const selectedLabel = computed(() => props.choices.find(option => option.id === recorded.value?.choiceId)?.label)
const recording = ref(false)
const canSend = computed(() => !recording.value && !!(choice.value || comment.value.trim()))

async function send() {
  if (busy.value || recorded.value || props.sourceChanged || !canSend.value) return
  const answer = { choiceId: choice.value, comment: comment.value.trim() }
  busy.value = true
  error.value = ''
  try {
    await props.submit(answer)
    sent.value = answer
    choice.value = ''
    comment.value = ''
    error.value = ''
    if (props.draftKey) props.drafts?.delete(props.draftKey)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t('Try again. Your answer is still here.')
  } finally {
    busy.value = false
  }
}

async function openDiscussion() {
  if (!props.discuss || openingChat.value) return
  openingChat.value = true
  error.value = ''
  try {
    await props.discuss()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t('Could not open the chat draft.')
  } finally {
    openingChat.value = false
  }
}
</script>

<template>
  <section class="queue-question" :aria-labelledby="titleId ?? `${id}-question`">
    <div v-if="sources.length" class="queue-question__sources" role="group" :aria-label="t('Sources')">
      <span>{{ t('Sources') }}</span>
      <button
        v-for="source in sources"
        :key="source.path"
        type="button"
        class="rq-link"
        :title="source.path"
        @click="emit('openSource', source.path)"
      >{{ source.label }}</button>
    </div>
    <h4 :id="titleId ?? `${id}-question`" tabindex="-1">{{ question }}</h4>
    <div v-if="recorded" class="queue-question__receipt">
      <strong role="status">{{ t('Answer sent') }}</strong>
      <p v-if="selectedLabel">{{ selectedLabel }}</p>
      <p v-if="recorded.comment" class="queue-question__answer">{{ recorded.comment }}</p>
      <p>{{ t('No memory change was approved.') }}</p>
      <div v-if="discuss">
        <button type="button" class="rq-link queue-question__discuss" :disabled="openingChat" @click="openDiscussion">
          {{ openingChat ? t('Opening draft…') : t('Discuss answer in chat') }}
        </button>
      </div>
      <p v-if="error" role="alert" class="queue-question__error">{{ error }}</p>
    </div>
    <p v-else-if="sourceChanged" role="status">{{ t('The original finding changed. This question no longer accepts an answer.') }}</p>
    <form v-else class="queue-question__form" @submit.prevent="send">
      <fieldset v-if="choices.length" :disabled="busy">
        <legend>{{ t('Choose an answer') }}</legend>
        <label v-for="option in choices" :key="option.id" class="queue-question__choice">
          <input v-model="choice" type="radio" :name="`${id}-choice`" :value="option.id">
          <span>{{ option.label }}</span>
        </label>
        <label class="queue-question__choice">
          <input v-model="choice" type="radio" :name="`${id}-choice`" value="">
          <span>{{ t('Write my own answer') }}</span>
        </label>
      </fieldset>
      <div>
        <label :for="`${id}-comment`">{{ choice ? t('Add context (optional)') : t('Your answer') }}</label>
        <DictationField @recording="recording = $event">
          <textarea :id="`${id}-comment`" v-model="comment" rows="3" maxlength="2000" :disabled="busy" />
        </DictationField>
      </div>
      <p v-if="error" role="alert" class="queue-question__error">{{ t('Could not send the answer.') }} {{ error }}</p>
      <div class="queue-question__actions">
        <button type="submit" class="rq-btn rq-btn--primary" :disabled="busy || !canSend">
          {{ busy ? t('Sending…') : t('Send answer') }}
        </button>
        <p>{{ t('Answers give Ciaobot context. They don’t approve changes.') }}</p>
      </div>
    </form>
  </section>
</template>

<style scoped>
.queue-question {
  display: grid;
  gap: var(--space-3);
  min-width: 0;
  overflow-wrap: anywhere;
}

h4, p, fieldset { margin: 0; }
h4 { font: inherit; font-weight: 700; }

.queue-question__sources,
.queue-question__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-3);
  color: var(--fg2);
}

.queue-question__sources button, .queue-question__discuss { min-height: 44px; text-align: left; }
.queue-question__form { display: grid; gap: var(--space-3); }
fieldset { min-width: 0; border: 0; padding: 0; }
legend { padding: 0; margin-block-end: var(--space-1); }
legend, label { font-weight: 600; }

.queue-question__choice {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  font-weight: 400;
}

input { flex: none; accent-color: var(--accent); }

textarea {
  display: block;
  box-sizing: border-box;
  width: 100%;
  margin-block-start: var(--space-1);
  padding: var(--space-2);
  resize: vertical;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font: inherit;
  font-size: max(16px, 1em);
}

textarea:focus-visible, input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.queue-question__actions button { min-height: 44px; }
.queue-question__error { color: var(--error-text); }
.queue-question__receipt { display: grid; gap: var(--space-1); }
.queue-question__answer { white-space: pre-wrap; }
</style>
