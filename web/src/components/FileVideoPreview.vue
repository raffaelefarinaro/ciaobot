<template>
  <div v-if="failed" class="video-error" role="alert">
    {{ t('Could not play this video. Try downloading it to open in another player.') }}
  </div>
  <video
    v-else
    class="file-video"
    :src="src"
    :aria-label="`${t('Video')}: ${filename}`"
    controls
    playsinline
    preload="metadata"
    @error="failed = true"
  ></video>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, ref, watch } from 'vue'

const props = defineProps<{ filePath: string; filename: string; reloadToken: number }>()
const failed = ref(false)
const src = computed(() => `/api/workspace-binary?path=${encodeURIComponent(props.filePath.replace(/:\d+$/, ''))}&t=${props.reloadToken}`)
watch(src, () => { failed.value = false })
</script>

<style scoped>
.file-video {
  display: block;
  align-self: center;
  width: 100%;
  max-height: 100%;
  border-radius: var(--radius-sm);
}
.video-error {
  padding: 24px;
  text-align: center;
  color: var(--error-text);
}
</style>
