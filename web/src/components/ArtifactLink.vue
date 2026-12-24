<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { t } from '../i18n'
import { handleAppLinkClick, isPlainLeftClick } from '../lib/appLinks'
import { artifactLink } from '../lib/artifactLinks'

const props = defineProps<{
  frame?: HTMLIFrameElement | null
  beforeNavigate?: () => Promise<boolean>
}>()
const href = ref<string | null>(null)
const cancel = ref<HTMLButtonElement>()
function dismiss() { href.value = null }
function cancelOffer() {
  dismiss()
  props.frame?.contentWindow?.focus()
}

// The file viewer also handles Escape at document capture. Consume it
// first, only while focus is inside this confirmation.
function onEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !(event.target instanceof Node) ||
      !cancel.value?.parentElement?.contains(event.target)) return
  event.preventDefault()
  event.stopPropagation()
  cancelOffer()
}

// Even a focused frame with transient activation can forge a message during
// an unrelated click. It may only offer a link. Freeze the displayed URL
// until dismissed and require a separate gesture in trusted host chrome.
function offer(event: MessageEvent) {
  const frame = props.frame
  if (href.value || !frame?.contentWindow || event.source !== frame.contentWindow ||
      event.origin !== 'null' || document.activeElement !== frame ||
      !navigator.userActivation?.isActive || event.data?.frame !== 'ciao-artifact' ||
      event.data.type !== 'ciao:artifact-link') return
  href.value = artifactLink(event.data.href)
  if (href.value) void nextTick(() => cancel.value?.focus())
}
function follow(event: MouseEvent) {
  if (!event.isTrusted || !isPlainLeftClick(event) || !href.value) {
    event.preventDefault()
    return
  }
  handleAppLinkClick(event, props.beforeNavigate)
  dismiss()
}
watch(() => props.frame, (frame, _, cleanup) => {
  dismiss()
  frame?.addEventListener('load', dismiss)
  cleanup(() => frame?.removeEventListener('load', dismiss))
}, { immediate: true })
onMounted(() => {
  window.addEventListener('message', offer)
  window.addEventListener('keydown', onEscape, true)
})
onBeforeUnmount(() => {
  window.removeEventListener('message', offer)
  window.removeEventListener('keydown', onEscape, true)
})
</script>

<template>
  <div v-if="href" class="artifact-link" role="status">
    <button ref="cancel" type="button" class="btn-small" @click="cancelOffer">{{ t('Cancel') }}</button>
    <a :href="href" :target="href.startsWith('/') ? undefined : '_blank'"
      rel="noopener noreferrer" dir="ltr" @click="follow" @auxclick.prevent>{{ href }}</a>
  </div>
</template>

<style scoped>
.artifact-link {
  display: flex;
  min-width: 0;
  flex-shrink: 0;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4);
  background: var(--bg3);
}
.artifact-link button,
.artifact-link a {
  min-height: 44px;
  min-width: 44px;
}
.artifact-link a {
  flex: 1;
  max-height: 5em;
  overflow: auto;
  overflow-wrap: anywhere;
  color: var(--accent);
  text-decoration: underline;
  padding-block: var(--space-2);
}
</style>
