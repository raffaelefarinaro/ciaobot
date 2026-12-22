<template>
  <div class="queued-content">
    <div v-if="hasChips" class="queued-attachments">
      <ComposerImageChip
        v-for="(img, i) in images || []"
        :key="`img-${img}-${i}`"
        :source="imageSource(img)"
        :download-name="img.startsWith('data:') ? 'image' : img"
        :label="`Image ${i + 1}`"
        :chat-id="chatId"
        readonly
      />
      <span
        v-for="(comment, i) in parsed.comments"
        :key="`comment-${i}`"
        class="comment-chip"
        :title="commentTitle(comment)"
      >
        <AppIcon class="comment-chip-icon" :name="comment.kind === 'chat' ? 'comment' : 'doc'" :size="14" />
        <span class="comment-chip-body comment-chip-body--static">
          <template v-if="comment.kind === 'chat'">
            <span class="comment-chip-quote">"{{ truncate(comment.selection, 40) }}"</span>
            <span v-if="comment.comment" class="comment-chip-note">{{ truncate(comment.comment, 40) }}</span>
          </template>
          <template v-else>
            <span class="comment-chip-file">{{ comment.source }}</span>
            <span v-if="comment.comment" class="comment-chip-note">{{ truncate(comment.comment, 40) }}</span>
          </template>
        </span>
      </span>
      <ComposerAttachmentChip
        v-for="(file, i) in parsed.attachments"
        :key="`file-${file.name}-${i}`"
        :name="file.name"
        :in-place="!!file.path"
        readonly
      />
    </div>
    <span v-if="parsed.text" class="queued-text" :class="{ 'queued-text--clamped': clamped }">{{ parsed.text }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from './AppIcon.vue'
import ComposerAttachmentChip from './ComposerAttachmentChip.vue'
import ComposerImageChip from './ComposerImageChip.vue'
import { parseQueuedMessage, type QueuedComment } from '../lib/queuedMessage'
import './composerAttachments.css'

const props = defineProps<{
  text: string
  images?: string[]
  chatId?: string
  clamped?: boolean
}>()

const parsed = computed(() => parseQueuedMessage(props.text || ''))
const hasChips = computed(() => Boolean(props.images?.length) || parsed.value.comments.length > 0 || parsed.value.attachments.length > 0)

function imageSource(img: string): string {
  return img.startsWith('data:') ? img : `/api/images/${img}`
}

function truncate(value: string, limit: number): string {
  if (!value) return ''
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

function commentTitle(comment: QueuedComment): string {
  return comment.kind === 'chat'
    ? [comment.selection, comment.comment].filter(Boolean).join('\n\n')
    : [comment.source, comment.selection, comment.comment].filter(Boolean).join('\n\n')
}
</script>

<style scoped>
.queued-content {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.queued-attachments {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.queued-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fg);
}
.queued-text--clamped {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: normal;
}
</style>
