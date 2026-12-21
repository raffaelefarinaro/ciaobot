import { computed, shallowRef } from 'vue'
import { useStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { useProjectStore } from './projects'
import { api } from '../lib/api'
import { artifactUrl, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { t } from '../i18n'

// A cold chat can outlive its menu while the saved artifact index loads.
export const useHomePinOrderStore = defineStore('homePinOrder', () => {
  const projects = useProjectStore()
  const scope = computed(() => `ciao.home.${encodeURIComponent(projects.activeWorkspace)}`)
  const order = useStorage<string[]>(() => `${scope.value}.pins`, [], undefined, { flush: 'sync', writeDefaults: false })
  const index = shallowRef<{ workspace: string; artifacts: Artifact[] }>()
  const keys = computed(() => new Set(Array.isArray(order.value) ? order.value.filter(k => typeof k === 'string') : []))
  function setPinned(key: string, pinned: boolean, visible: string[] = []) {
    const next = new Set([...keys.value, ...visible])
    if (pinned) next.add(key)
    else next.delete(key)
    order.value = [...next]
  }
  async function pinChat(id: string) {
    const workspace = projects.activeWorkspace
    try {
      const { artifacts } = index.value?.workspace === workspace ? index.value
        : await api.get<{ artifacts: Artifact[] }>(artifactUrl(workspace))
      if (projects.activeWorkspace !== workspace || projects.projectFor(id)?.workspace !== workspace
        || !projects.activeChatsAll.some(c => c.chat_id === id)) return
      setPinned(`chat:${id}`, true, artifacts.filter(a => a.saved && !a.archived).map(a => `artifact:${a.id}`))
    } catch (e) {
      if (projects.activeWorkspace === workspace) projects.pushErrorToast(t('Could not load artifacts.'), apiErrorMessage(e))
    }
  }
  return { scope, order, keys, setPinned, pinChat, index }
})
