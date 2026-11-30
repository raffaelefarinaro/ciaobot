<template>
  <span class="composer-attach image-btn">
    <!-- The app on its own engine can hand over a path; one paperclip opens
         both ways in, so the composer row keeps a single attach control. The
         menu is Reka's action menu: arrows, typeahead, Escape back to the
         trigger, and a 44px row on touch. -->
    <DropdownMenuRoot v-if="inPlaceAvailable" :modal="false">
      <DropdownMenuTrigger as-child>
        <button
          type="button"
          class="composer-attach-btn"
          :disabled="disabled"
          aria-label="Attach"
          title="Attach a copy, or use a file or folder in place"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <!-- as-child, with the box in this template: the scoped styles reach
             only elements rendered here, not the popper wrapper Reka builds. -->
        <DropdownMenuContent as-child side="top" align="start" :side-offset="6" :collision-padding="8">
          <div class="composer-attach-menu">
            <DropdownMenuItem as-child @select="emit('copy')">
              <button type="button">
                <span class="composer-attach-text">
                  <span class="composer-attach-name">Attach a copy</span>
                  <span class="composer-attach-detail">Copies the file into the project and attaches it. Images go in as images.</span>
                </span>
              </button>
            </DropdownMenuItem>
            <DropdownMenuItem as-child @select="emit('in-place')">
              <button type="button">
                <span class="composer-attach-text">
                  <span class="composer-attach-name">Use in place</span>
                  <span class="composer-attach-detail">Nothing is copied. The agent gets the path of the file or folder on this Mac and reads it there.</span>
                </span>
              </button>
            </DropdownMenuItem>
          </div>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>
    <!-- A browser tab cannot see a path, so it has the copy action alone, with
         no greyed-out choice that cannot work there. -->
    <button
      v-else
      type="button"
      class="composer-attach-btn"
      :disabled="disabled"
      aria-label="Attach files"
      title="Attach files"
      @click="emit('copy')"
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
    </button>
  </span>
</template>

<script setup lang="ts">
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui'

withDefaults(defineProps<{
  /** The Mac app on its own engine: both the copy and the path are possible. */
  inPlaceAvailable?: boolean
  disabled?: boolean
}>(), { inPlaceAvailable: false })

const emit = defineEmits<{ copy: []; 'in-place': [] }>()
</script>

<style scoped>
/* The trigger keeps the composer's existing icon-button geometry; the parent
   still names the root .image-btn, so its row and touch rules apply. */
.composer-attach {
  flex: none;
}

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

/* The parent's .image-btn ring covers the whole trigger; the button inside
   adds none of its own, so focus is one ring rather than two. */
.composer-attach:focus-within {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.composer-attach-menu {
  z-index: 310;
  box-sizing: border-box;
  min-width: 260px;
  max-width: min(360px, calc(100vw - 16px));
  max-height: var(--reka-popper-available-height, 60dvh);
  overflow-y: auto;
  padding: var(--space-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: 0 16px 36px -12px rgb(0 0 0 / 60%);
}

.composer-attach-menu button {
  display: flex;
  align-items: flex-start;
  width: 100%;
  min-height: var(--touch);
  padding: 8px 12px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.composer-attach-menu button:hover,
.composer-attach-menu button[data-highlighted] {
  background: var(--bg3);
}

.composer-attach-menu button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.composer-attach-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.composer-attach-name {
  font-size: var(--text-base);
  font-weight: 600;
}

.composer-attach-detail {
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.3;
}
</style>
