<template>
  <!-- What the agent is given for this chat: how full the context window is,
       and what is sent with every turn. Shared by the rail and the drawer. -->
  <section class="cd-section agent-context" :aria-labelledby="usageLabelId">
    <div class="cd-head">
      <h3 :id="usageLabelId" class="cd-heading">
        <button class="context-info" type="button" aria-haspopup="dialog" @click="showInfo">
          {{ t('Context') }}
          <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <circle cx="10" cy="10" r="8" /><path d="M10 9v6M10 5v2" />
          </svg>
        </button>
      </h3>
      <button
        v-if="hasSession || contextPct != null || compacted"
        type="button"
        class="cd-action cd-head-action agent-context-compact"
        :disabled="compactDisabled"
        :aria-busy="compacting ? 'true' : undefined"
        :title="t('Compact this chat\'s context into a shorter summary')"
        @click="emit('compact')"
      >{{ compacting ? t('Compacting…') : t('Compact') }}</button>
    </div>
    <div
      v-if="contextPct != null"
      class="agent-context-meter"
      role="meter"
      :aria-valuenow="Math.min(contextPct, 100)"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-label="t('Context window used')"
      :aria-valuetext="contextTokensLabel ? `${contextPctLabel}, ${contextTokensLabel}` : undefined"
      :title="contextTokensLabel || undefined"
    >
      <span class="agent-context-track"><span class="agent-context-fill" :style="{ width: `${Math.min(100, contextPct)}%` }"></span></span>
      <span class="agent-context-pct">{{ t('{pct} used').replace('{pct}', contextPctLabel) }}</span>
    </div>
    <p v-if="contextPct == null" class="context-note">{{ compacted ? t('Compacted. Waiting for the next reading.') : t('Usage not reported yet.') }}</p>
    <p v-else-if="previous" class="context-note">{{ t('Last reported usage') }}</p>
    <dialog ref="info" class="context-dialog" :aria-labelledby="infoTitle" @keydown.esc.stop @click.self="closeInfo">
      <div class="context-body">
        <div class="cd-head">
          <h3 :id="infoTitle">{{ t('Context') }}</h3>
          <button type="button" class="cd-action cd-head-action cd-action--icon" :aria-label="t('Close')" @click="closeInfo"><AppIcon name="close" /></button>
        </div>
        <strong v-if="contextTokensLabel">{{ contextTokensLabel }}</strong>
        <p>{{ t('The context window is how much the model can read at once, including instructions, messages and tool results.') }}</p>
        <p>{{ t('As the window fills, the agent can summarize earlier messages automatically. Compact requests a summary now. Your chat history stays available.') }}</p>
        <ContextInstructions v-if="opened" :project="project" :reveal-key="reveal" @close="closeInfo" @open-file="openFile" />
      </div>
    </dialog>
  </section>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import './chatDetails.css'
import { computed, defineAsyncComponent, ref, useId, watch } from 'vue'
import type { ProjectInfo } from '../lib/types'
import AppIcon from './AppIcon.vue'
import { formatTokens } from '../lib/workspaceGuide'

const ContextInstructions = defineAsyncComponent(() => import('./ContextInstructions.vue'))
const opened = ref(false)
const reveal = ref(0)

const props = defineProps<{
  project: ProjectInfo | null | undefined
  /** Percent of the context window used as of the last reply, when the provider reported it. */
  contextPct: number | null
  hasSession?: boolean
  previous?: boolean
  /** A compaction is newer than the last reported usage, so the old figure no longer holds. */
  compacted?: boolean
  /** Tokens in use and the window's size behind `contextPct`, when the provider reported them. */
  contextUsed?: number | null
  contextSize?: number | null
  /** A compact request is in flight. */
  compacting: boolean
  /** The chat is streaming or a compact request is in flight. */
  compactDisabled: boolean
  /** Bumped by a caller that points at this section ("See what Ciao knows"): opens Always loaded. */
  revealKey?: number
}>()
const emit = defineEmits<{ 'open-file': [path: string]; compact: [] }>()

// Unique per instance: the rail and the drawer are one component, and the
// Context heading must not collide with anything else's.
const usageLabelId = useId()
const infoTitle = useId()
const info = ref<HTMLDialogElement>()
function showInfo() {
  opened.value = true
  info.value?.showModal?.()
}
watch(() => props.revealKey, key => {
  if (key) {
    reveal.value++
    showInfo()
  }
}, { flush: 'post' })
function closeInfo() { info.value?.close?.() }
function openFile(path: string) {
  closeInfo()
  emit('open-file', path)
}

function shortTokens(tokens: number): string {
  return tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M` : formatTokens(Math.round(tokens))
}
const contextTokensLabel = computed(() => {
  if (props.contextPct == null || props.contextUsed == null || !props.contextSize) return ''
  return t('{used} of {size} tokens').replace('{used}', shortTokens(props.contextUsed)).replace('{size}', shortTokens(props.contextSize))
})

const contextPctLabel = computed(() => {
  const pct = props.contextPct
  if (pct == null) return ''
  return `${pct < 10 ? Math.round(pct * 10) / 10 : Math.round(pct)}%`
})

</script>

<style scoped>
.context-info { display: flex; gap: var(--space-1); align-items: center; font: inherit; color: var(--fg); background: none; border: 0; padding: 0; cursor: pointer; min-height: 32px; }
.context-info svg { color: var(--fg2); }
.context-info:hover { color: var(--accent); }
.agent-context .agent-context-compact { border: 1px solid var(--border); background: var(--bg); padding-inline: var(--space-3); border-radius: var(--radius-sm); color: var(--fg); }
.context-note { margin: 0; color: var(--fg2); font-size: var(--text-sm); }
.context-dialog { margin: auto; padding: 0; width: min(30rem, 92vw); max-height: 80dvh; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg); color: var(--fg); }
.context-dialog::backdrop { background: rgb(0 0 0 / 40%); }
.context-body { padding: var(--space-4); line-height: 1.5; font-size: var(--text-base); }
.context-body h3 { margin: 0; font-size: 1.1em; }
.context-body > p { color: var(--fg2); margin: var(--space-3) 0; }
@media (pointer: coarse) { .context-info { min-height: var(--touch); } }
.agent-context-meter { display: flex; align-items: center; gap: var(--space-3); min-height: 32px; }
.agent-context-track {
  flex: 1;
  min-width: 0;
  height: 4px;
  border-radius: 999px;
  background: var(--bg3);
  overflow: hidden;
}
.agent-context-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
}
.agent-context-pct { flex: none; min-width: 6ch; color: var(--fg2); font-variant-numeric: tabular-nums; text-align: right; }
</style>
