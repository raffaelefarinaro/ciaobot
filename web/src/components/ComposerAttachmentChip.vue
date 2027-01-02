<template>
  <span class="comment-chip file-chip" :class="{ 'is-uploading': upload }" :data-upload-id="upload && `file-${upload.id}`" :title="tooltip">
    <AppIcon class="comment-chip-icon" name="doc" :size="14" />
    <span class="file-chip-name">{{ name }}</span>
    <span v-if="inPlace" class="file-chip-tag">{{ t('in place') }}</span>
    <ComposerUploadProgress v-if="upload || uploaded" :upload="upload" :label="name" />
    <button v-if="!readonly && !grouped && (!upload || upload.itemId != null)" type="button" class="comment-chip-remove" :disabled="removingDisabled" :aria-label="t('Remove {name}').replace('{name}', () => name)" :title="t('Remove')" @click="emit('remove')">&times;</button>
  </span>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed } from 'vue'
import AppIcon from './AppIcon.vue'
import ComposerUploadProgress from './ComposerUploadProgress.vue'
import type { ComposerUpload } from '../composables/useComposerInputs'
import './composerAttachments.css'

const props = defineProps<{ name: string; upload?: ComposerUpload; uploaded?: boolean; inPlace?: boolean; outside?: boolean; grouped?: boolean; removingDisabled?: boolean; readonly?: boolean }>()
const emit = defineEmits<{ remove: [] }>()
const tooltip = computed(() => props.inPlace
  ? (props.outside
    ? t('{name}: used in place, nothing copied (outside this chat\'s folders)')
    : t('{name}: used in place, nothing copied')).replace('{name}', () => props.name)
  : props.name)
</script>

<style scoped>
.file-chip-tag { flex-shrink: 0; font-size: 11px; color: var(--fg3); }
</style>
