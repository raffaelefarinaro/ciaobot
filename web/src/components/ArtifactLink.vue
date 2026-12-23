<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { t } from '../i18n'
import { handleAppLinkClick, isPlainLeftClick } from '../lib/appLinks'
import { artifactLink } from '../lib/artifactLinks'

const props = defineProps<{
  frame?: HTMLIFrameElement | null
  beforeNavigate?: () => Promise<boolean>
}>()
const href = ref<string | null>(null)
function dismiss() { href.value = null }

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
onMounted(() => window.addEventListener('message', offer))
onBeforeUnmount(() => window.removeEventListener('message', offer))
</script>

<template>
  <div v-if="href" class="artifact-link" role="status">
    <a :href="href" :target="href.startsWith('/') ? undefined : '_blank'"
      rel="noopener noreferrer" dir="ltr" @click="follow" @auxclick.prevent>{{ href }}</a>
    <button type="button" class="btn-small" @click="dismiss">{{ t('Cancel') }}</button>
  </div>
</template>

<style scoped>
.artifact-link {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4);
  background: var(--bg3);
}
.artifact-link a {
  flex: 1;
  min-width: 0;
  max-height: 5em;
  overflow: auto;
  overflow-wrap: anywhere;
  color: var(--accent);
  text-decoration: underline;
  padding-block: var(--space-2);
}
</style>
