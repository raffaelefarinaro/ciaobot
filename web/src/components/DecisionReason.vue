<template>
  <div class="form-group decision-reason">
    <label :for="`${idPrefix}-reason`">{{ t(label) }}</label>
    <DictationField @recording="emit('recording', $event)">
      <textarea
        :id="`${idPrefix}-reason`"
        rows="2"
        :maxlength="REASON_MAX"
        :value="modelValue"
        :disabled="disabled"
        @input="emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
      ></textarea>
    </DictationField>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import DictationField from './DictationField.vue'
import { REASON_MAX } from '../lib/decisionReasons'

withDefaults(defineProps<{
  modelValue: string
  disabled?: boolean
  idPrefix: string
  label?: string
}>(), { label: 'Why? (optional)' })
const emit = defineEmits<{ 'update:modelValue': [value: string]; recording: [active: boolean] }>()
</script>

<style scoped>
.decision-reason textarea:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
@media (pointer: coarse) {
  .decision-reason textarea {
    min-height: 2.75rem;
  }
}
</style>
