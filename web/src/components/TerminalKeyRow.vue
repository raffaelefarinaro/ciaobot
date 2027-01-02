<script setup lang="ts">
/**
 * The on-screen keys a soft keyboard cannot produce (#1894).
 *
 * The row only renders buttons and reports presses; the pane owns the wire
 * and the screen. A tap must not take the focus from the shell — on a
 * phone that would also close the soft keyboard — so both pointerdown and
 * mousedown have their default prevented; the click still fires.
 * `pointer` is false for a keyboard activation (Enter/Space on a focused
 * key, `detail === 0`), which keeps the focus on the key.
 */
import { computed, nextTick, ref } from 'vue'
import { t } from '../i18n'
import { TERMINAL_KEYS, type TerminalKey } from '../lib/terminalKeys'

defineProps<{ disabled?: boolean }>()
const emit = defineEmits<{ press: [key: TerminalKey, pointer: boolean]; paste: [pointer: boolean] }>()

const more = ref(false)
type Action = TerminalKey | 'paste' | 'toggle'
const primary: Action[] = ['paste', 'tab', 'ctrl-c', 'up', 'down', 'toggle', 'enter']
const secondary: Action[] = ['toggle', 'escape', 'left', 'right', 'ctrl-d', 'enter']
const keys = computed(() => (more.value ? secondary : primary).map(key => {
  if (key === 'paste') return { key, name: t('Paste'), label: t('Paste') }
  if (key === 'toggle') return {
    key, name: more.value ? t('Back') : t('More keys'), label: more.value ? t('Back') : '…',
  }
  const def = TERMINAL_KEYS.find(item => item.key === key)!
  return { key, name: t(def.name), label: key === 'enter' ? '↵' : def.label }
}))

async function onClick(key: Action, event: MouseEvent): Promise<void> {
  const pointer = event.detail > 0
  if (key === 'toggle') {
    const button = event.currentTarget as HTMLButtonElement
    more.value = !more.value
    // The toggle moves between the end and start of the row.
    await nextTick()
    if (!pointer) button.focus({ preventScroll: true })
  } else if (key === 'paste') {
    emit('paste', pointer)
  } else {
    emit('press', key, pointer)
  }
}
</script>

<template>
  <div class="tp-keys" role="toolbar" :aria-label="t('Terminal keys')">
    <button
      v-for="def in keys"
      :key="def.key"
      type="button"
      class="tp-key"
      :class="{ 'tp-enter': def.key === 'enter', 'tp-symbol': def.label.length === 1, 'tp-back': more && def.key === 'toggle' }"
      :aria-label="def.name"
      :aria-expanded="def.key === 'toggle' ? more : undefined"
      :title="def.name"
      :disabled="disabled"
      @pointerdown.prevent
      @mousedown.prevent
      @click="onClick(def.key, $event)"
    >{{ def.label }}</button>
  </div>
</template>

<style scoped>
.tp-keys {
  display: none;
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-2);
  border-top: 1px solid var(--border);
  background: var(--bg2);
}
.tp-key {
  flex: 1 0 0;
  min-width: var(--touch);
  min-height: var(--touch);
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--bg3);
  color: var(--fg);
  font-family: var(--font);
  font-size: var(--text-sm);
  font-weight: 600;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.tp-symbol { font-size: var(--text-lg); }
.tp-back { flex-grow: 1.5; }
.tp-enter { background: var(--accent); color: var(--on-accent); }
.tp-key:disabled { color: var(--fg3); background: transparent; cursor: not-allowed; }
.tp-key:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
.tp-key:enabled:active { box-shadow: inset 0 0 0 2px currentColor; }
@media (pointer: coarse) {
  .tp-keys { display: flex; }
}
@container (max-width: 540px) {
  .tp-keys { display: flex; }
}
/* Seven 44px targets leave 12px for six gaps at 320px. */
@container (max-width: 347px) {
  .tp-keys { padding-inline: 0; gap: calc(var(--space-1) / 2); }
}
</style>
