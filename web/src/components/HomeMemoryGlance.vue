<template>
  <section class="home-memory" aria-labelledby="home-memory-title">
    <h3 id="home-memory-title" class="rail-title">Memory</h3>
    <p class="sr-only" role="status" aria-live="polite" aria-atomic="true">{{ liveStatus }}</p>
    <div class="home-memory-list">
      <router-link
        :to="skillsPath"
        class="docked-row home-memory-row"
        :aria-label="`Skill suggestions. ${skillWords}`"
        data-glance="skills"
      >
        <span class="docked-row-title">Skill suggestions</span>
        <span class="docked-row-detail">{{ skillWords }}</span>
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
  </section>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { changesDayWords } from '../lib/changesFeed'
import { waitingSuggestionWords } from '../lib/skillProposals'
import { memorySectionPath } from '../stores/memoryMap'
import { useChangesStore } from '../stores/changes'
import { useProjectStore } from '../stores/projects'
import { useSkillProposalsStore } from '../stores/skillProposals'

/**
 * Home · At a glance: the two Memory counts the rail carries, each opening the
 * page that owns the whole list. Both are reads of stores the sidebar and the
 * Memory pages already share, scoped to the active workspace. Home refreshes
 * both whenever it opens (a store already reading that workspace joins the
 * read), so a re-entry recovers a failure; nothing here starts a background
 * job. The Changes row names the feed's own engine-local day, never the
 * browser's "today", so a cached feed read before midnight cannot claim to be
 * today's. A first read in flight says so; a failed read says so rather than
 * showing an invented zero; a failed refresh keeps the last read and says it
 * could not refresh.
 */
const projects = useProjectStore()
const skills = useSkillProposalsStore()
const changes = useChangesStore()

watch(() => projects.activeWorkspace, ws => {
  if (!ws) return
  skills.show(ws)
  changes.show(ws)
  void skills.refresh()
  void changes.refresh()
}, { immediate: true })

const skillsPath = memorySectionPath('skills')
const changesPath = memorySectionPath('changes')

const skillList = computed(() => (
  skills.list && skills.list.workspace === projects.activeWorkspace ? skills.list : null
))
const changeFeed = computed(() => (
  changes.feed && changes.feed.workspace === projects.activeWorkspace ? changes.feed : null
))

function withRefresh(words: string, error: string): string {
  return error ? `${words} Could not refresh.` : words
}

const skillWords = computed(() => {
  const list = skillList.value
  if (!list) return skills.error ? 'Could not read the suggestions.' : 'Checking suggestions.'
  return withRefresh(waitingSuggestionWords(list), skills.error)
})

const changeWords = computed(() => {
  const feed = changeFeed.value
  if (!feed) return changes.error ? 'Could not read recent changes.' : 'Checking recent changes.'
  return withRefresh(changesDayWords(feed), changes.error)
})

/** One polite announcement when both first reads settle, not one per source. */
const liveStatus = computed(() => {
  if ((!skillList.value && !skills.error) || (!changeFeed.value && !changes.error)) return 'Checking memory counts.'
  return `${skillWords.value} ${changeWords.value}`
})
</script>

<style scoped>
.home-memory { margin-top: var(--space-5); }
.home-memory-list { border-top: 1px solid var(--border); }
</style>
