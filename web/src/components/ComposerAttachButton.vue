<template>
  <span class="composer-attach image-btn">
    <component :is="inPlaceAvailable ? NativeMenu : 'span'" class="composer-attach-trigger"
      @pick-copy="emit('copy')" @in-place="emit('in-place')">
      <button
        type="button"
        class="composer-attach-btn"
        :disabled="disabled"
        :aria-label="inPlaceAvailable ? t('Attach') : t('Attach files')"
        :title="inPlaceAvailable ? t('Attach a copy, or use a file or folder in place') : t('Attach files')"
        @click="!inPlaceAvailable && emit('copy')"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.19 9.19a2 2 0 0 1-2.83-2.83l8.48-8.48"/></svg>
      </button>
    </component>
  </span>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { defineAsyncComponent } from 'vue'

// Only the desktop host can request a path. A browser needs the paperclip
// and its direct file picker, without loading the native actions menu.
const NativeMenu = defineAsyncComponent(() => import('./NativeComposerAttachMenu.vue'))
defineProps<{ inPlaceAvailable?: boolean; disabled?: boolean }>()
const emit = defineEmits<{ copy: []; 'in-place': [] }>()
</script>

<style scoped>
.composer-attach { flex: none; }
.composer-attach-trigger { display: contents; }
.composer-attach-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.composer-attach-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.composer-attach:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
