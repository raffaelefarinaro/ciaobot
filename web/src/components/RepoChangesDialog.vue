<template>
  <DialogRoot :open="open" modal @update:open="value => { if (!value) emit('close') }">
    <DialogPortal>
      <!-- The file viewer's window: same backdrop, frame and title bar. -->
      <DialogOverlay class="rcd-backdrop" />
      <DialogContent class="rcd-modal" aria-modal="true">
        <header class="rcd-header">
          <div class="rcd-titles">
            <DialogTitle as="div" class="rcd-title">{{ title }}</DialogTitle>
            <DialogDescription as="div" class="rcd-subtitle" :title="subtitle">{{ subtitle }}</DialogDescription>
          </div>
          <div class="rcd-actions">
            <span v-if="diffTotals" class="rcd-count" :aria-label="t('{added} lines added, {removed} removed').replace('{added}', String(diffTotals.added)).replace('{removed}', String(diffTotals.removed))">+{{ diffTotals.added }} −{{ diffTotals.removed }}</span>
            <button type="button" class="rcd-text-btn" :disabled="loading" @click="load">{{ t('Refresh') }}</button>
            <DialogClose as-child>
              <button type="button" class="btn-icon rcd-close" :title="t('Close (Esc)')" :aria-label="t('Close')">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              </button>
            </DialogClose>
          </div>
        </header>
        <div class="rcd-body" aria-live="polite">
          <p v-if="loading" class="rcd-note" role="status">{{ t('Loading checkout changes…') }}</p>
          <div v-else-if="error" class="rcd-note" role="alert">
            <p>{{ t('Could not read checkout changes.') }}</p>
            <button type="button" class="rcd-text-btn" @click="load">{{ t('Retry') }}</button>
          </div>
          <p v-else-if="changes?.state === 'unavailable'" class="rcd-note" role="status">{{ changes.reason === 'unsupported_checkout' ? t('This checkout uses Git features that cannot be read safely.') : t('Changes are unavailable for this checkout.') }}</p>
          <template v-else-if="changes?.state === 'ready'">
            <p v-if="changes.truncated" class="rcd-note" role="status">{{ t('Snapshot truncated to keep it within the display limit.') }}</p>
            <p v-if="!patches.length && !changes.untracked.length" class="rcd-note" role="status">{{ t('No uncommitted changes.') }}</p>
            <section v-for="patch in patches" :key="patch.label" class="rcd-section">
              <h3 class="rcd-heading">{{ t(patch.label) }} <span class="rcd-count">+{{ patch.diff.added }} −{{ patch.diff.removed }}</span></h3>
              <div class="rcd-diff" role="list" :aria-label="t('{label} changes, line by line').replace('{label}', t(patch.label))">
                <p
                  v-for="(row, n) in patch.diff.rows"
                  :key="n"
                  class="rcd-row"
                  :class="`rcd-row--${row.kind}`"
                  role="listitem"
                ><span class="rcd-sign" aria-hidden="true">{{ SIGN[row.kind] }}</span><span class="sr-only">{{ SIGN_WORDS[row.kind] }}</span>{{ row.text }}<span v-if="row.file" class="rcd-count"> +{{ row.file.added }} −{{ row.file.removed }}</span></p>
              </div>
            </section>
            <section v-if="changes.untracked.length" class="rcd-section">
              <h3 class="rcd-heading">{{ t('Untracked') }}</h3>
              <ul class="rcd-untracked"><li v-for="(name, index) in changes.untracked" :key="`${index}:${name}`">{{ name }}</li></ul>
            </section>
          </template>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { api } from '../lib/api'
import { parseGitDiff, type GitDiff, type GitDiffRow } from '../lib/gitDiff'

/**
 * A chat checkout's uncommitted changes, read on open, in the file viewer's
 * window so a large patch never floods Chat details. Closing returns there.
 */
const props = defineProps<{ open: boolean; chatId: string; title: string; subtitle: string }>()
const emit = defineEmits<{ close: [] }>()

type Changes = { state: 'ready'; source: 'worktree' | 'linked_checkout'; staged: string; unstaged: string; untracked: string[]; truncated: boolean } | { state: 'unavailable'; reason?: string }
const loading = ref(false)
const error = ref(false)
const changes = ref<Changes | null>(null)
let requestId = 0

async function load() {
  const request = ++requestId
  loading.value = true
  error.value = false
  try {
    const result = await api.get<Changes>(`/api/chats/${encodeURIComponent(props.chatId)}/worktree-changes`)
    if (request === requestId) changes.value = result
  } catch {
    if (request === requestId) error.value = true
  } finally {
    if (request === requestId) loading.value = false
  }
}

// Every open reads afresh; a close or another chat drops any read in flight.
watch(() => [props.open, props.chatId] as const, ([open]) => {
  requestId++
  changes.value = null
  error.value = false
  loading.value = false
  if (open) void load()
}, { immediate: true })
onBeforeUnmount(() => { requestId++ })

const patches = computed(() => {
  const ready = changes.value?.state === 'ready' ? changes.value : null
  if (!ready) return []
  const out: { label: string; diff: GitDiff }[] = []
  if (ready.staged) out.push({ label: 'Staged', diff: parseGitDiff(ready.staged) })
  if (ready.unstaged) out.push({ label: 'Unstaged', diff: parseGitDiff(ready.unstaged) })
  return out
})
const diffTotals = computed(() => patches.value.length
  ? patches.value.reduce((sum, p) => ({ added: sum.added + p.diff.added, removed: sum.removed + p.diff.removed }), { added: 0, removed: 0 })
  : null)
const SIGN: Record<GitDiffRow['kind'], string> = { add: '+', del: '−', ctx: '', hunk: '', file: '', note: '' }
const SIGN_WORDS = computed<Partial<Record<GitDiffRow['kind'], string>>>(() => ({ add: t('added:') + ' ', del: t('removed:') + ' ' }))
</script>

<style scoped>
/* Frame and title bar follow FileViewerModal's .fv-backdrop/.fv-modal/.fv-header. */
.rcd-backdrop { position: fixed; inset: 0; z-index: 1000; background: rgba(0, 0, 0, 0.5); }
.rcd-modal {
  position: fixed;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  z-index: 1001;
  display: flex;
  flex-direction: column;
  width: min(1200px, calc(100vw - 32px));
  height: min(94vh, 1100px);
  overflow: hidden;
  background: var(--bg2);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35);
  outline: none;
}
.rcd-header {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 52px;
  padding: 4px 8px 4px 16px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  box-sizing: border-box;
}
.rcd-titles { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
.rcd-title { flex: 0 1 auto; min-width: 0; font-weight: 650; font-size: var(--text-lg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rcd-subtitle { flex: 0 1000 auto; min-width: 0; font-size: var(--text-sm); color: var(--fg3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rcd-actions { display: flex; gap: 6px; flex-shrink: 0; align-items: center; }
.rcd-close { color: var(--fg2); }
.rcd-close:hover { color: var(--fg); }
.rcd-text-btn {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elev);
  color: var(--fg);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
  white-space: nowrap;
}
.rcd-text-btn:hover { border-color: var(--border-strong); }
.rcd-text-btn:disabled { opacity: 0.6; cursor: default; }
.rcd-body { flex: 1; min-width: 0; overflow: auto; padding: 20px 24px 40px; }
.rcd-note { margin: 0 0 12px; color: var(--fg2); font-size: var(--text-sm); }
.rcd-section + .rcd-section { margin-top: 20px; }
.rcd-heading { margin: 0 0 8px; font-size: var(--text-sm); font-weight: 650; }
.rcd-count { color: var(--fg3); font-weight: 400; font-family: var(--font-mono); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.rcd-diff { border: 1px solid var(--border); border-radius: 8px; background: var(--bg3); overflow: hidden; }
.rcd-row {
  margin: 0;
  padding: 0 12px 0 28px;
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.6;
  text-indent: -16px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.rcd-sign { display: inline-block; width: 16px; text-indent: 0; font-weight: 700; }
.rcd-row--add { background: color-mix(in srgb, var(--success) 16%, transparent); }
.rcd-row--add .rcd-sign { color: var(--success); }
.rcd-row--del { background: color-mix(in srgb, var(--error) 14%, transparent); }
.rcd-row--del .rcd-sign { color: var(--error-text); }
.rcd-row--hunk, .rcd-row--note { color: var(--fg3); }
.rcd-row--file { padding-top: 6px; padding-bottom: 2px; font-weight: 600; border-top: 1px solid var(--border); background: var(--bg2); }
.rcd-row--file:first-child { border-top: 0; }
.rcd-untracked { margin: 0; padding-left: 1.2em; font-family: var(--font-mono); font-size: var(--text-xs); line-height: 1.6; }
.rcd-untracked li { white-space: pre-wrap; overflow-wrap: anywhere; }

@media (max-width: 640px) {
  .rcd-modal {
    top: var(--chrome-top);
    left: 0;
    transform: none;
    width: 100vw;
    height: calc(100dvh - var(--chrome-top) - var(--safe-bottom));
    border-radius: 0;
  }
  .rcd-body { padding: 14px 16px 32px; }
  .rcd-subtitle, .rcd-actions > .rcd-count { display: none; }
}
</style>
