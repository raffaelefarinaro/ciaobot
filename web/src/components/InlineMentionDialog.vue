<template>
  <Teleport to="body">
    <div v-if="detail" class="mention-backdrop" @click.self="emit('close')">
      <section ref="dialog" role="dialog" aria-modal="true" :aria-labelledby="heading" class="mention-dialog">
        <header>
          <h2 :id="heading"><small>{{ t(detail.kind) }}</small>{{ detail.name }}</h2>
          <button type="button" class="btn" @click="emit('close')">{{ t('Close') }}</button>
        </header>
        <p>{{ detail.description }}</p>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import type { MentionDetail } from '../composables/useInlineMentions'
import { useModalFocus } from '../composables/useModalFocus'
import { t } from '../i18n'

const props = defineProps<{ detail: MentionDetail | null }>()
const emit = defineEmits<{ close: [] }>()
const heading = useId()
const dialog = ref<HTMLElement | null>(null)
useModalFocus(dialog, computed(() => !!props.detail), { onEscape: () => emit('close') })
</script>

<style scoped>
.mention-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgb(0 0 0 / 50%);
}
.mention-dialog {
  box-sizing: border-box;
  width: min(100%, 28rem);
  min-width: 0;
  max-height: 80dvh;
  overflow: auto;
  overflow-wrap: anywhere;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: 12px;
  color: var(--fg);
  padding: 20px;
}
header { display: flex; align-items: start; justify-content: space-between; gap: 12px; }
h2 { margin: 0; font-size: 1.1rem; }
small { display: block; font-size: .8rem; color: var(--fg2); }
button { min-height: 44px; min-width: 44px; flex: none; }
p { margin: 12px 0 0; white-space: pre-wrap; }
</style>

<style>
/* Markdown bubbles are injected after Vue has applied component scopes. */
button.inline-mention {
  display: inline-block;
  max-width: 100%;
  padding: 0 5px;
  border-radius: 5px;
  border: 0;
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  color: var(--accent);
  font: inherit;
  font-weight: 550;
  text-align: inherit;
  white-space: normal;
  overflow-wrap: anywhere;
  cursor: pointer;
}
button.inline-mention:hover { background-color: color-mix(in srgb, var(--accent) 20%, transparent); }
button.inline-mention[data-inline-mention^="/"] { font-family: var(--font-mono, monospace); font-size: .92em; }
button.inline-mention > .app-icon {
  display: inline-block;
  margin-inline-end: .2em;
  vertical-align: -.15em;
}
button.inline-mention > small { margin-inline-start: .4em; font-size: .85em; color: var(--fg); font-weight: 400; }
button.inline-mention:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
@media (pointer: coarse) {
  button.inline-mention {
    min-height: var(--touch, 44px);
    min-width: var(--touch, 44px);
    border-block: 6px solid transparent;
    background-clip: padding-box;
    border-radius: 5px / 11px;
  }
}
</style>
