<template>
  <div class="home-memory">
    <p class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-glance-status="queue">{{ queueWords }}</p>
    <p class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-glance-status="changes">{{ changeWords }}</p>
    <div v-if="queueWords || changeWords" class="home-memory-list">
      <router-link
        v-if="queueWords"
        :to="queuePath"
        class="docked-row home-memory-row"
        :aria-label="`${t('Memory Queue')}. ${queueWords}`"
        data-glance="queue"
      >
        <span class="docked-row-title">{{ t('Memory Queue') }}</span>
        <span class="docked-row-detail">{{ queueWords }}</span>
      </router-link>
      <router-link
        v-if="changeWords"
        :to="changesPath"
        class="docked-row home-memory-row"
        :aria-label="`${t('Changes')}. ${changeWords}`"
        data-glance="changes"
      >
        <span class="docked-row-title">{{ t('Changes') }}</span>
        <span class="docked-row-detail">{{ changeWords }}</span>
      </router-link>
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '@/i18n'
import { computed, watch } from 'vue'
import { changesDayWords } from '../lib/changesFeed'
import { memorySectionPath } from '../stores/memoryMap'
import { useChangesStore } from '../stores/changes'
import { useProjectStore } from '../stores/projects'
import { useUnsureStore } from '../stores/unsure'
import { useMemoryProposalsStore } from '../stores/skillProposals'
import { useHomeQueueStore } from '../stores/homeQueue'

/**
 * Home · At a glance: the two Memory counts the rail carries, each opening the
 * page that owns the list. Changes uses the feed's engine-local date
 * so a cached read before midnight cannot claim to be today's.
 */
const projects = useProjectStore()
const unsure = useUnsureStore()
const changes = useChangesStore()
const proposals = useMemoryProposalsStore()
const managed = useHomeQueueStore()

watch(() => projects.activeWorkspace, ws => {
  if (!ws) return void managed.refresh('')
  if (unsure.workspace !== ws) unsure.show(ws)
  else if (!unsure.loading) void unsure.refresh()
  changes.show(ws)
  void changes.refresh()
  if (proposals.workspace !== ws) proposals.show(ws)
  else if (!proposals.loading) void proposals.refresh()
  void managed.refresh(ws)
}, { immediate: true })

// Home may have loaded the queue before the archive captured its evidence.
watch([() => projects.activeWorkspace, () => projects.recentArchiveCount], ([ws, count], [previous, before]) => {
  if (ws && ws === previous && count > before) void managed.refresh(ws, { afterArchive: true })
})

const proposalList = computed(() => proposals.list?.workspace === projects.activeWorkspace ? proposals.list : null)
const queuePath = computed(() => {
  const path = memorySectionPath('queue')
  if (unsureList.value?.counts.waiting || managed.counts?.questions) return path
  if (proposalList.value?.counts.waiting) return `${path}?section=skills`
  return managed.counts?.captured ? `${path}?section=managed` : path
})
const changesPath = memorySectionPath('changes')

const unsureList = computed(() => (
  unsure.list?.workspace === projects.activeWorkspace ? unsure.list : null
))
const changeFeed = computed(() => (
  changes.feed && changes.feed.workspace === projects.activeWorkspace ? changes.feed : null
))

function withRefresh(words: string, error: string): string {
  return error ? `${words} ${t('Could not refresh.')}` : words
}

const queueWords = computed(() => {
  const waiting = unsureList.value?.counts.waiting
  const list = proposalList.value
  const n = list?.counts.waiting
  const counts = managed.counts
  const parts: string[] = []
  if (waiting) parts.push((unsure.error ? t('{n} waiting in Unsure on last check') : t('{n} waiting in Unsure')).replace('{n}', String(waiting)))
  if (counts?.questions) parts.push(counts.questions === 1 && !counts.moreQuestions
    ? t('1 open question')
    : t('{n} open questions').replace('{n}', `${counts.questions}${counts.moreQuestions ? '+' : ''}`))
  if (n) parts.push(n === 1 && !list?.truncated
    ? t('1 proposal')
    : t('{n} proposals').replace('{n}', `${n}${list?.truncated ? '+' : ''}`))
  if (counts?.captured) parts.push(t('{n} captured').replace('{n}', `${counts.captured}${counts.more ? '+' : ''}`))
  const notices: string[] = []
  if (unsure.error) notices.push(waiting ? t('Could not refresh.') : t('Could not read Unsure.'))
  if (proposals.error) notices.push(list ? t('Could not refresh proposals.') : t('Could not read proposals.'))
  else if (list && ((!list.found && list.folder_state !== 'missing') || list.skipped || list.truncated)) notices.push(t('Proposal list incomplete.'))
  if (managed.failed) notices.push(t('Could not refresh captured activity or questions.'))
  else if (counts && ((!counts.captured && counts.more) || (!counts.questions && counts.moreQuestions))) notices.push(t('Queue check incomplete.'))
  return [parts.length ? `${parts.join(' · ')}.` : '', ...notices].filter(Boolean).join(' ')
})

const changeWords = computed(() => {
  const feed = changeFeed.value
  if (!feed) return changes.error ? t('Could not read recent changes.') : ''
  if (!feed.today.lines_changed && !feed.today.skill_suggestions && !feed.today.chats_processed && feed.undo_log !== 'unreadable') {
    return changes.error ? t('Could not refresh recent changes.') : ''
  }
  return withRefresh(changesDayWords(feed), changes.error)
})
</script>
