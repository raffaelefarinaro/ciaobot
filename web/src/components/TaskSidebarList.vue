<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { t } from '../i18n'
import { formatCardDue, readableTasks, taskLanes, taskRailMark } from '../lib/taskBoard'
import { useTaskBoardStore } from '../stores/taskBoard'
import ActivityGlyph from './ActivityGlyph.vue'
import SidebarListSkeleton from './SidebarListSkeleton.vue'
import SidebarRow from './SidebarRow.vue'

const props = defineProps<{ workspace: string }>()
const emit = defineEmits<{ 'new-task': [] }>()
const route = useRoute()
// The board page owns the read. Opening the sidebar must not reload it.
const board = useTaskBoardStore()
const loaded = computed(() => board.loadedWorkspace === props.workspace)
// To do carries New even when empty. Done shows today's completions.
const lanes = computed(() => taskLanes(readableTasks(board.rows), { status: 'all', order: board.order })
  .filter(lane => lane.status === 'backlog' || lane.tasks.length > 0))
</script>

<template>
  <SidebarListSkeleton v-if="!loaded && !board.loadError" :label="t('Loading tasks')" :groups="2" :rows="2" />
  <div v-else-if="!loaded" class="task-sidebar-error" role="alert">
    <p class="sidebar-empty-note">{{ board.loadError }}</p>
    <button type="button" class="sidebar-label-link" @click="board.reload(workspace)">{{ t('Retry') }}</button>
  </div>
  <template v-else>
    <div
      v-for="lane in lanes"
      :key="lane.status"
      class="schedule-group"
      role="group"
      :aria-labelledby="`task-lane-heading-${lane.status}`"
    >
      <div v-if="lane.status === 'backlog'" class="sidebar-label-row">
        <h2 :id="`task-lane-heading-${lane.status}`" class="schedule-group-header">{{ t(lane.label) }}</h2>
        <button
          type="button"
          class="sidebar-label-link"
          :aria-label="t('New task')"
          :title="t('New task')"
          @click="emit('new-task')"
        ><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>{{ t('New') }}</button>
      </div>
      <h2 v-else :id="`task-lane-heading-${lane.status}`" class="schedule-group-header">{{ t(lane.label) }}</h2>
      <p v-if="!lane.tasks.length" class="sidebar-empty-note">{{ t('Nothing to do yet.') }}</p>
      <div v-else class="schedule-group-items">
        <SidebarRow
          v-for="task in lane.tasks"
          :key="task.id"
          :to="`/tasks/${task.id}`"
          class="task-sidebar-item"
          :text="task.title"
          :meta="formatCardDue(task.due)"
          :muted="lane.status === 'done'"
          :active="route.params.taskId === task.id"
          :aria-current="route.params.taskId === task.id ? 'page' : undefined"
        >
          <span v-if="taskRailMark(task) === 'working'" class="schedule-mark" :title="t('The agent is working on this task')"><ActivityGlyph kind="working" /></span>
          <span v-else-if="taskRailMark(task) === 'needs'" class="schedule-mark" :title="t('The agent needs you')"><ActivityGlyph kind="alert" /></span>
          <span v-else-if="taskRailMark(task) === 'unread'" class="schedule-mark task-review-mark" :title="t('Ready to review')"><span class="task-review-dot" aria-hidden="true" /><span class="sr-only">{{ t('Ready to review') }}</span></span>
        </SidebarRow>
      </div>
    </div>
  </template>
</template>

<style scoped>
.task-review-dot {
  display: block;
  width: 6px;
  height: 6px;
  margin: 0 4px;
  border-radius: 50%;
  background: var(--accent);
}
.task-sidebar-error {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
}
</style>
