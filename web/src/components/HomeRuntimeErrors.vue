<template>
  <div v-if="summary?.count" class="runtime-errors">
    <p class="docked-row-title">
      {{ summary.count === 1 ? '1 engine error' : `${summary.count} engine errors` }}
    </p>
    <p v-if="summary.workspace !== projects.activeWorkspace" class="docked-row-detail">
      Opens a draft in your primary workspace.
    </p>
    <button class="btn-secondary btn-small" type="button" :disabled="pending" @click="checkErrors">
      {{ pending ? 'Opening chat…' : 'Check errors' }}
    </button>
    <p v-if="error" class="docked-row-detail" role="alert">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '../lib/api'
import { useProjectStore } from '../stores/projects'

type RuntimeIssues = { workspace: string; count: number; draft?: string }

const projects = useProjectStore()
const route = useRoute()
const summary = ref<RuntimeIssues | null>(null)
const pending = ref(false)
const error = ref('')
let mounted = true

onMounted(async () => {
  if (!['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(window.location.hostname)) return
  try {
    summary.value = await api.get<RuntimeIssues>('/api/runtime-issues')
  } catch { /* Host-only notice; never infer an error from a failed read. */ }
})
onBeforeUnmount(() => { mounted = false })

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
      error.value = 'Could not open the troubleshooting draft. Try again.'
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
.runtime-errors button { min-height: var(--touch); }
</style>
