<template>
  <Transition v-bind="disclosure">
  <div v-if="summary?.count" class="runtime-errors">
    <p class="docked-row-title">
      {{ summary.count === 1 ? t('1 engine error') : t('{n} engine errors').replace('{n}', String(summary.count)) }}
    </p>
    <p v-if="summary.workspace !== projects.activeWorkspace" class="docked-row-detail">
      {{ t('Opens a draft in your primary workspace.') }}
    </p>
    <div class="runtime-errors-actions">
      <button class="btn-secondary btn-small" type="button" :disabled="pending" @click="checkErrors">
        {{ pending ? t('Opening chat…') : t('Check errors') }}
      </button>
      <button class="btn-secondary btn-small" type="button" :disabled="pending" @click="dismiss">{{ t('Dismiss') }}</button>
    </div>
    <p v-if="error" class="docked-row-detail" role="alert">{{ error }}</p>
  </div>
  </Transition>
</template>

<script setup lang="ts">
import { t } from '@/i18n'
import { onBeforeUnmount, ref } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '../lib/api'
import { disclosure } from '../lib/disclosureMotion'
import { useProjectStore } from '../stores/projects'

type RuntimeIssues = { workspace: string; count: number; draft?: string }

const projects = useProjectStore()
const route = useRoute()
const props = defineProps<{ initialSummary: RuntimeIssues }>()
const summary = ref(props.initialSummary)
const pending = ref(false)
const error = ref('')
let mounted = true

onBeforeUnmount(() => { mounted = false })

// Errors logged so far stop counting; the engine keeps its log, and a new
// error shows the notice again.
async function dismiss(): Promise<void> {
  if (pending.value) return
  pending.value = true
  error.value = ''
  try {
    const report = await api.post<RuntimeIssues>('/api/runtime-issues/dismiss')
    if (mounted) summary.value = report
  } catch {
    if (mounted) error.value = t('Could not dismiss these errors. Try again.')
  } finally {
    pending.value = false
  }
}

async function checkErrors(): Promise<void> {
  if (pending.value || !summary.value) return
  const workspace = summary.value.workspace
  const originWorkspace = projects.activeWorkspace
  const originRoute = route.fullPath
  const stillOnHome = (expectedWorkspace: string) => (
    mounted && route.fullPath === originRoute && projects.activeWorkspace === expectedWorkspace
  )
  pending.value = true
  error.value = ''
  try {
    const report = await api.get<RuntimeIssues>('/api/runtime-issues?report=1')
    if (!stillOnHome(originWorkspace)) return
    if (report.workspace !== workspace || !report.count) {
      summary.value = report
      return
    }
    const general = projects.projects.find(project => project.workspace === workspace && project.name === 'General')
    if (!general || !report.draft) throw new Error('No troubleshooting draft is available.')
    if (originWorkspace !== workspace && !(await projects.switchWorkspace(workspace, {
      transition: false, isCurrent: () => stillOnHome(originWorkspace),
    }))) return
    if (!stillOnHome(workspace)) return
    await projects.createChat(general.project_id, 'Check Ciaobot errors', report.draft, undefined, {
      requireNew: true, manualApproval: true, shouldOpen: () => stillOnHome(workspace),
    })
  } catch {
    if (stillOnHome(originWorkspace) || stillOnHome(workspace)) {
      error.value = t('Could not open the troubleshooting draft. Try again.')
    }
  } finally {
    pending.value = false
  }
}
</script>

<style scoped>
.runtime-errors {
  display: grid;
  justify-items: start;
  gap: var(--space-2);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
}
.runtime-errors .docked-row-title { margin: 0; color: var(--error-text); }
.runtime-errors-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.runtime-errors button { min-height: var(--touch); }
</style>
