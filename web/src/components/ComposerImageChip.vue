<template>
  <span ref="chip" class="comment-chip image-preview" :class="{ 'is-uploading': upload }" :data-upload-id="upload && `image-${upload.id}`" :title="label">
    <img v-if="url" :src="url" alt="" aria-hidden="true" class="image-preview-thumb" @click="open" />
    <button v-if="url" type="button" class="comment-chip-body image-ref-chip" :aria-label="t('Open {name}').replace('{name}', () => label.toLowerCase())" :title="t('Open image')" @click.stop.prevent="open">
      <span class="comment-chip-note">{{ label }}</span>
    </button>
    <template v-else>
      <AppIcon name="image" class="image-preview-thumb" :size="24" />
      <span class="comment-chip-note">{{ label }}</span>
    </template>
    <ComposerUploadProgress v-if="upload || uploaded" :upload="upload" :label="label" />
    <span v-else-if="!readonly" class="image-status-space" aria-hidden="true"></span>
    <button v-if="!readonly && source && (!upload || upload.itemId != null)" type="button" class="comment-chip-remove image-preview-remove" :disabled="removingDisabled" :aria-label="t('Remove {name}').replace('{name}', () => label.toLowerCase())" :title="t('Remove')" @click="emit('remove')">&times;</button>
  </span>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { ref, watch } from 'vue'
import { useFileViewerStore } from '../stores/fileViewer'
import ComposerUploadProgress from './ComposerUploadProgress.vue'
import AppIcon from './AppIcon.vue'
import type { ComposerUpload } from '../composables/useComposerInputs'
import './composerAttachments.css'

const props = defineProps<{ source: string | File | null; label: string; downloadName?: string; chatId?: string; upload?: ComposerUpload; uploaded?: boolean; removingDisabled?: boolean; readonly?: boolean }>()
const emit = defineEmits<{ remove: [] }>()
const viewer = useFileViewerStore()
const chip = ref<HTMLElement | null>(null)
const url = ref('')

watch(() => props.source, (source, _, onCleanup) => {
  if (!source || typeof source === 'string') {
    url.value = source ?? ''
    return
  }
  const preview = URL.createObjectURL(source)
  url.value = preview
  onCleanup(() => URL.revokeObjectURL(preview))
}, { immediate: true })

function open(): void {
  // The viewer uses this name for Download. Keep the extension and original bytes.
  if (props.source instanceof File) viewer.openImageFile(props.source, props.source.name || props.label, props.chatId, chip.value)
  else if (url.value) viewer.openImageUrl(url.value, props.downloadName || props.label, props.chatId, chip.value)
}
</script>

<style scoped>
.image-status-space { flex: none; width: 4ch; font-weight: 600; }
.image-preview-thumb,
.image-ref-chip { cursor: zoom-in; }
.image-ref-chip:hover .comment-chip-note { color: var(--accent2); }
</style>
