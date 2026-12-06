<template>
  <div class="home-memory">
    <p class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-glance-status="queue">{{ queueWords }}</p>
    <p class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-glance-status="changes">{{ changeWords }}</p>
    <div class="home-memory-list">
      <router-link
        :to="queuePath"
        class="docked-row home-memory-row"
        :aria-label="`Memory Queue. ${queueWords}`"
        data-glance="queue"
      >
        <span class="docked-row-title">Memory Queue</span>
        <span class="docked-row-detail">{{ queueWords }}</span>
      </router-link>
      <router-link
        :to="changesPath"
        class="docked-row home-memory-row"
        :aria-label="`Changes. ${changeWords}`"
        data-glance="changes"
      >
        <span class="docked-row-title">Changes</span>
        <span class="docked-row-detail">{{ changeWords }}</span>
      </router-link>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { changesDayWords } from '../lib/changesFeed'
import { memorySectionPath } from '../stores/memoryMap'
import { useChangesStore } from '../stores/changes'
import { useProjectStore } from '../stores/projects'
import { useUnsureStore } from '../stores/unsure'

/**
 * Home · At a glance: the two Memory counts the rail carries, each opening the
 * page that owns the list. The Queue opens on Unsure, so its detail counts
 * only the items waiting there. Changes uses the feed's engine-local date
 * so a cached read before midnight cannot claim to be today's.
 */
const projects = useProjectStore()
const unsure = useUnsureStore()
const changes = useChangesStore()

watch(() => projects.activeWorkspace, ws => {
  if (!ws) return
  if (unsure.workspace !== ws) unsure.show(ws)
  else if (!unsure.loading) void unsure.refresh()
  changes.show(ws)
  void changes.refresh()
}, { immediate: true })

const queuePath = memorySectionPath('queue')
const changesPath = memorySectionPath('changes')

const unsureList = computed(() => (
  unsure.list?.workspace === projects.activeWorkspace ? unsure.list : null
))
const changeFeed = computed(() => (
  changes.feed && changes.feed.workspace === projects.activeWorkspace ? changes.feed : null
))

function withRefresh(words: string, error: string): string {
  return error ? `${words} Could not refresh.` : words
}

const queueWords = computed(() => {
  const list = unsureList.value
  if (!list) return unsure.error ? 'Could not read Unsure.' : 'Checking Unsure.'
  const waiting = list.counts.waiting
  if (unsure.error) return waiting ? `${waiting} waiting in Unsure on last check. Could not refresh.` : 'Could not refresh Unsure.'
  return waiting ? `${waiting} waiting in Unsure.` : 'Open Unsure, Proposals, or Captured activity.'
})

const changeWords = computed(() => {
  const feed = changeFeed.value
  if (!feed) return changes.error ? 'Could not read recent changes.' : 'Checking recent changes.'
  return withRefresh(changesDayWords(feed), changes.error)
})
</script>
