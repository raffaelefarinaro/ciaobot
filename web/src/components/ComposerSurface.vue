<template>
  <component :is="as" class="composer-surface">
    <slot />
  </component>
</template>

<script setup lang="ts">
withDefaults(defineProps<{ as?: 'div' | 'form' }>(), { as: 'div' })
</script>

<!-- The controls belong to the caller's slots. Scope their shared styles to
     this surface, including the attach component rendered inside the bar. -->
<style>
.composer-surface {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 7px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-composer);
  background: var(--bg2);
  box-shadow: 0 12px 40px rgb(0 0 0 / 12%);
  transition: border-color 160ms var(--ease), box-shadow 160ms var(--ease);
}

.composer-surface:focus-within {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border-strong));
  box-shadow: 0 12px 40px rgb(0 0 0 / 12%), 0 0 0 3px color-mix(in srgb, var(--accent) 14%, transparent);
}

.composer-surface .chat-input {
  display: block;
  width: 100%;
  box-sizing: border-box;
  resize: none;
  height: auto;
  min-height: 56px;
  max-height: 200px;
  padding: 10px 12px 6px;
  border: 0;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: calc(15px * var(--font-scale));
  line-height: 1.45;
}
.composer-surface .chat-input:focus { outline: none; box-shadow: none; }
.composer-surface .chat-input::placeholder { color: var(--fg3); }

.composer-surface .composer-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  container: chat-composer / inline-size;
  min-width: 0;
  padding: 6px 2px 0;
  border-top: 1px solid var(--border);
}
.composer-surface .composer-bar:focus { outline: none; }
.composer-surface .composer-bar:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.composer-surface .composer-spacer { flex: 1; min-width: 0; }

.composer-surface .composer-model { position: relative; min-width: 0; height: auto; }
.composer-surface .composer-chip {
  /* The separator's negative margin cancels this gap, so both read it. */
  --composer-chip-gap: 6px;
  display: inline-flex;
  align-items: center;
  gap: var(--composer-chip-gap);
  min-width: 0;
  max-width: 100%;
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  background: var(--bg-elev);
  color: var(--fg2);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
  transition: border-color 120ms var(--ease), color 120ms var(--ease);
}
.composer-surface .composer-chip:hover:not(:disabled),
.composer-surface .composer-chip[aria-expanded="true"] { border-color: var(--border-strong); color: var(--fg); }
.composer-surface .composer-chip svg { flex: none; }
.composer-surface .composer-chip-provider,
.composer-surface .composer-chip-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-surface .composer-chip-label { max-width: 30ch; }
.composer-surface .composer-chip-sep { flex: none; margin: 0 calc(-1 * var(--composer-chip-gap)); white-space: pre; }
.composer-surface .composer-model-dot {
  width: 7px;
  height: 7px;
  flex: 0 0 7px;
  border-radius: 50%;
  background: var(--accent2);
}

.composer-surface .composer-kbd {
  margin-right: 6px;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--fg3);
  font-size: var(--text-sm);
}
.composer-surface .composer-kbd kbd {
  display: inline-grid;
  place-items: center;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  box-sizing: border-box;
  border: 1px solid var(--border-strong);
  border-bottom-width: 2px;
  border-radius: 5px;
  background: var(--bg-elev);
  color: var(--fg2);
  font-family: var(--font);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1;
}

.composer-surface .image-btn {
  flex-shrink: 0;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: var(--radius-pill);
  color: var(--fg2);
  transition: background 120ms var(--ease), color 120ms var(--ease);
}
.composer-surface .image-btn:hover { background: var(--bg3); color: var(--fg); }
.composer-surface .send-btn {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-pill);
  cursor: pointer;
  transition: background 120ms var(--ease), transform 120ms var(--ease);
  background: var(--accent);
  color: var(--on-accent);
}
.composer-surface .send-btn:hover { background: var(--accent-strong); }
.composer-surface .send-btn:active { transform: scale(0.96); }
.composer-surface .send-btn:disabled { opacity: 0.4; cursor: not-allowed; transform: none; }
.composer-surface .send-btn.is-stop { background: var(--bg3); color: var(--fg); }
.composer-surface .send-btn.is-stop:hover { background: color-mix(in srgb, var(--error) 22%, var(--bg3)); }

@media (pointer: coarse) {
  .composer-surface .chat-input { font-size: max(16px, var(--text-base)); }
}
@media (max-width: 520px) {
  .composer-surface .composer-chip--named .composer-chip-provider,
  .composer-surface .composer-chip--named .composer-chip-sep { display: none; }
  /* No room to spare on a phone: the chips tighten, and their labels carry no
     minimum width, so a chip shrinks by ellipsising its label and keeps its
     icon and dropdown arrow inside its border. */
  .composer-surface .composer-chip { --composer-chip-gap: var(--space-1); padding: 0 var(--space-2); }
}
@media (pointer: coarse), (max-width: 700px) {
  .composer-surface .composer-chip { min-height: var(--touch); }
  .composer-surface .image-btn,
  .composer-surface .send-btn { width: var(--touch); height: var(--touch); }
}
@media (max-width: 700px) {
  .composer-surface .composer-kbd { display: none; }
  .composer-surface .composer-chip-label { max-width: 16ch; }
}
@media (max-width: 767px) {
  .composer-surface .chat-input { padding: 12px; line-height: 1.25; min-height: var(--touch); }
}
@container chat-composer (max-width: 320px) {
  .composer-surface .composer-kbd { display: none; }
  .composer-surface .composer-chip--named { --composer-chip-gap: var(--space-1); padding-inline: 6px; }
}
@media (prefers-reduced-motion: reduce) {
  .composer-surface { transition: none; }
}
</style>
