<script setup lang="ts">
import { t } from '../../i18n'
import DictationField from '../DictationField.vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { writeClipboard } from '../../lib/codeCopy'
import { cloneMailDraft, formatMailDraft, validateMailDraft } from '../../lib/mailDraftHandoff'
import type { MailDraftErrors } from '../../lib/mailDraftHandoff'
import type { ChatAction, MailDraft } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'

const props = defineProps<{ chatId: string; action: ChatAction; disabled?: boolean }>()
const store = useProjectStore()
const form = ref<HTMLFormElement | null>(null)
const draft = ref<MailDraft | null>(null)
const errors = ref<MailDraftErrors>({})
const feedback = ref('')
const copying = ref(false)
const recording = ref({ subject: false, body: false })
const copyBlocked = computed(() => props.disabled || copying.value || recording.value.subject || recording.value.body)
let disposed = false

watch([() => props.action.id, () => props.action.revision], () => {
  draft.value = props.action.draft ? cloneMailDraft(props.action.draft) : null
  errors.value = {}
  feedback.value = ''
}, { immediate: true })
onBeforeUnmount(() => { disposed = true })

function current(id: string, revision: string | undefined): boolean {
  return !disposed && !props.disabled && props.action.id === id && props.action.revision === revision &&
    (store.chatActions[props.chatId] ?? []).some(a => a.id === id && a.revision === revision && a.kind === 'mail_draft_handoff' && a.state === 'open')
}

async function copy() {
  if (!draft.value || copyBlocked.value) return
  errors.value = validateMailDraft(draft.value)
  feedback.value = ''
  if (Object.keys(errors.value).length) {
    await nextTick()
    form.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
    return
  }
  const id = props.action.id
  const revision = props.action.revision
  if (!current(id, revision)) return
  copying.value = true
  const copied = await writeClipboard(formatMailDraft(draft.value), () => current(id, revision))
  if (current(id, revision)) feedback.value = copied ? 'Draft copied. Files are not copied; attach them in your mail client.' : 'Could not copy the draft. Try again.'
  copying.value = false
}

const lists = [
  { key: 'to', label: 'To' }, { key: 'cc', label: 'Cc' },
  { key: 'bcc', label: 'Bcc' }, { key: 'attachments', label: 'Attachments' },
] as const
</script>

<template>
  <form v-if="draft" ref="form" class="mail-draft" novalidate @submit.prevent="copy">
    <p>{{ t('From is a proposed account; confirm it in your mail client. Attachments are filename reminders only.') }}</p>
    <label :for="`${action.id}-from`">{{ t('From') }}</label>
    <input :id="`${action.id}-from`" v-model="draft.from_account" :disabled="disabled" :aria-invalid="!!errors.from_account" :aria-describedby="errors.from_account ? `${action.id}-from-error` : undefined">
    <p v-if="errors.from_account" :id="`${action.id}-from-error`" class="error">{{ errors.from_account }}</p>
    <fieldset v-for="list in lists" :key="list.key" :disabled="disabled">
      <legend>{{ t(list.label) }}</legend>
      <p v-if="!draft[list.key].length" class="hint">{{ t('None') }}</p>
      <div v-for="(_, index) in draft[list.key]" :key="index" class="entry">
        <label :for="`${action.id}-${list.key}-${index}`" class="sr-only">{{ t(list.label) }} {{ index + 1 }}</label>
        <input :id="`${action.id}-${list.key}-${index}`" v-model="draft[list.key][index]" :aria-invalid="!!errors[list.key]" :aria-describedby="errors[list.key] ? `${action.id}-${list.key}-error` : undefined">
        <button type="button" class="needs-you-btn" :aria-label="t('Remove {label} {index}').replace('{label}', t(list.label)).replace('{index}', String(index + 1))" @click="draft[list.key].splice(index, 1)">{{ t('Remove') }}</button>
      </div>
      <p v-if="errors[list.key]" :id="`${action.id}-${list.key}-error`" class="error">{{ errors[list.key] }}</p>
      <button type="button" class="needs-you-btn" :aria-label="t('Add {label}').replace('{label}', () => t(list.label))" :aria-invalid="!draft[list.key].length && !!errors[list.key]" :aria-describedby="errors[list.key] ? `${action.id}-${list.key}-error` : undefined" @click="draft[list.key].push('')">{{ t('Add {label}').replace('{label}', t(list.label)) }}</button>
    </fieldset>
    <label :for="`${action.id}-subject`">{{ t('Subject') }}</label>
    <DictationField :key="`subject-${action.revision}`" @recording="recording.subject = $event">
      <input :id="`${action.id}-subject`" v-model="draft.subject" :disabled="disabled" :aria-invalid="!!errors.subject" :aria-describedby="errors.subject ? `${action.id}-subject-error` : undefined">
    </DictationField>
    <p v-if="errors.subject" :id="`${action.id}-subject-error`" class="error">{{ errors.subject }}</p>
    <label :for="`${action.id}-body`">{{ t('Body') }}</label>
    <DictationField :key="`body-${action.revision}`" @recording="recording.body = $event">
      <textarea :id="`${action.id}-body`" v-model="draft.body" rows="8" :disabled="disabled" :aria-invalid="!!errors.body" :aria-describedby="errors.body ? `${action.id}-body-error` : undefined" />
    </DictationField>
    <p v-if="errors.body" :id="`${action.id}-body-error`" class="error">{{ errors.body }}</p>
    <p v-if="recording.subject || recording.body" class="hint" role="status">{{ t('Stop dictation to copy the draft.') }}</p>
    <button class="needs-you-btn" type="submit" :disabled="copyBlocked">{{ copying ? t('Copying…') : t('Copy draft') }}</button>
    <p v-if="feedback" role="status">{{ t(feedback) }}</p>
  </form>
</template>

<style scoped>
.mail-draft { display: grid; gap: 8px; flex: 1 1 100%; min-width: 0; }
.mail-draft p { margin: 0; line-height: 1.5; overflow-wrap: anywhere; }
fieldset { display: grid; gap: 8px; min-width: 0; margin: 0; padding: 0; border: 0; }
legend, label { color: var(--fg); }
input, textarea { box-sizing: border-box; width: 100%; min-width: 0; min-height: 44px; padding: 8px; color: var(--fg); background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius); font: inherit; }
input:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
textarea { resize: vertical; }
.entry { display: flex; gap: 8px; min-width: 0; }
.mail-draft button { justify-self: start; }
.hint { color: var(--fg2); }
.error { color: var(--error-text); }
</style>
