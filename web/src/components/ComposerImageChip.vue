<template>
  <span class="comment-chip image-preview" :class="{ 'is-uploading': upload }" :title="title">
    <img v-if="url" :src="url" alt="" aria-hidden="true" class="image-preview-thumb" @click="open" />
    <button type="button" class="comment-chip-body image-ref-chip" :aria-label="t('Open {name}').replace('{name}', () => label.toLowerCase())" :title="t('Open image')" @click.stop.prevent="open">
      <span class="comment-chip-note">{{ label }}</span>
    </button>
    <ComposerUploadProgress v-if="upload || uploaded" :upload="upload" :label="title || label" />
    <button type="button" class="comment-chip-remove image-preview-remove" :disabled="removingDisabled" :aria-label="t('Remove {name}').replace('{name}', () => label.toLowerCase())" :title="t('Remove')" @click="emit('remove')">&times;</button>
  </span>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { ref, watch } from 'vue'
import { useFileViewerStore } from '../stores/fileViewer'
import ComposerUploadProgress from './ComposerUploadProgress.vue'
import type { ComposerUpload } from '../composables/useComposerInputs'
import './composerAttachments.css'

const props = defineProps<{ source: string | File; label: string; title?: string; chatId?: string; upload?: ComposerUpload; uploaded?: boolean; removingDisabled?: boolean }>()
const emit = defineEmits<{ remove: [] }>()
const viewer = useFileViewerStore()
const url = ref('')

watch(() => props.source, (source, _, onCleanup) => {
  if (typeof source === 'string') {
    url.value = source
    return
  }
  const preview = URL.createObjectURL(source)
  url.value = preview
  onCleanup(() => {
    if (viewer.imageUrl === preview) viewer.close()
    URL.revokeObjectURL(preview)
  })
}, { immediate: true })

function open(): void {
  if (url.value) viewer.openImageUrl(url.value, props.title || props.label, props.chatId)
}
</script>

<style scoped>
.image-preview-thumb,
.image-ref-chip { cursor: zoom-in; }
.image-ref-chip:hover .comment-chip-note { color: var(--accent2); }
</style>
