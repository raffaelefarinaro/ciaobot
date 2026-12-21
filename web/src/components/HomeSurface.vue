<template>
  <div ref="pane" class="empty-state">
    <div class="home-workbench">
      <div class="home-main">
        <HomeIntake />
        <HousekeepingStrip v-if="needsStrip" />
        <HomeNoticeReopen />
        <HomeOnboardingResume />
        <HomeWelcomeCard v-if="welcome?.pending" />
        <HomeSetupCard />
        <HomeRecentChats ref="homeRecentRef" :pinned="chatPins" @pin="pins?.pinChat($event)" @choose-new-chat="emit('choose-new-chat', $event)">
          <Teleport v-if="projects.bootstrapped && projects.activeWorkspace" :to="rail" :disabled="!wide || !rail">
            <HomePins ref="pins" :key="projects.activeWorkspace" :workspace="projects.activeWorkspace" :wide="wide"
              @pins="chatPins = $event" />
          </Teleport>
        </HomeRecentChats>
        <HomeReviewSummary />
      </div>
      <div ref="rail" class="home-rail" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useWelcome } from '../composables/useWelcome'
import { useHomeNoticeWindows } from '../composables/useHomeNoticeWindows'
import { useHousekeepingStore } from '../stores/housekeeping'
import { chunkError } from './chunkError'
import HomeNoticeReopen from './HomeNoticeReopen.vue'
import HomeRecentChats from './HomeRecentChats.vue'
import HomePins from './HomePins.vue'
import { useProjectStore } from '../stores/projects'
import HomeIntake from './HomeIntake.vue'
import HomeReviewSummary from './HomeReviewSummary.vue'
import HomeSetupCard from './HomeSetupCard.vue'
import HomeOnboardingResume from './HomeOnboardingResume.vue'

const HousekeepingStrip = defineAsyncComponent({
  loader: () => import('./HousekeepingStrip.vue'),
  errorComponent: chunkError('Needs you'),
})
const HomeWelcomeCard = defineAsyncComponent({
  loader: () => import('./HomeWelcomeCard.vue'),
  errorComponent: chunkError('Welcome'),
})
const housekeeping = useHousekeepingStore()
const projects = useProjectStore()
const pane = ref<HTMLElement>()
const rail = ref<HTMLElement>()
const wide = ref(false)
const chatPins = ref<string[]>([])
const pins = ref<InstanceType<typeof HomePins>>()
watch(() => projects.activeWorkspace, () => { chatPins.value = [] }, { flush: 'sync' })
let observer: ResizeObserver | undefined
onBeforeUnmount(() => observer?.disconnect())
const route = useRoute()
const { pendingReveal } = useHomeNoticeWindows()
// Keep the strip mounted after the last action so it can announce its outcome
// and restore focus. A notice link needs the strip even when the list is empty.
const needsStrip = computed<boolean>(shown => shown || route.query.notice !== undefined || !!pendingReveal.value
  || housekeeping.actions.length > 0 || housekeeping.healthErrors.length > 0)
const { status: welcome, ensureStatus } = useWelcome()
onMounted(() => {
  if (pane.value && typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(([entry]) => { wide.value = entry.contentRect.width > 940 })
    observer.observe(pane.value)
  }
  housekeeping.init()
  void ensureStatus()
})

const emit = defineEmits<{ 'choose-new-chat': [workspace: string] }>()
const homeRecentRef = ref<InstanceType<typeof HomeRecentChats> | null>(null)
defineExpose({
  onArrow: (key: string) => homeRecentRef.value?.onArrow?.(key) ?? false,
})
</script>

<style scoped>
/* Home is top-aligned: nothing here is vertically centred, so the composer and
   the lists under it do not move when a row of "Needs you" appears, resolves or
   is hidden. The workbench carries the page gutter itself (--page-gutter), so
   the shell only keeps the device safe-area insets. */
.empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  gap: var(--space-3);
  color: var(--fg2);
  padding: var(--space-2) var(--safe-right) 0 var(--safe-left);
  text-align: left;
  overflow-y: auto;
  overflow-anchor: none;
}

.home-workbench {
  box-sizing: border-box;
  width: 100%;
  max-width: var(--page-max);
  margin: 0 auto;
  padding: var(--space-5) var(--page-gutter) 18px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 256px;
  align-items: start;
  gap: 32px;
}

/* One column, one gap. Every section root here used to carry its own top
   margin, and the result was three different distances between the composer
   and the next thing depending on which notices were open — 12px next to a
   notice, 42px down to the recent list, and the two summed wherever both
   applied. The gap lives here; the roots below hand theirs back. */
.home-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

/* Section roots give up their *block* margins so the gap is the only thing
   separating them — `margin-block`, not `margin`: these are flex items, and
   inline `auto` margins on a flex item absorb all the free space on the cross
   axis, which re-centres the chip and shrinks the setup card to fit-content.
   Their own inline margins (the three capped shells) stay as they were.
   `:deep()` because these are other components' root elements (and
   HousekeepingStrip's are a fragment, which inherits no scope id). Card,
   heading and row spacing inside each section is untouched. */
.home-main > :deep(.needs-you),
.home-main > :deep(.home-welcome),
.home-main > :deep(.home-setup),
.home-main > :deep(.home-notice-reopen),
.home-main > :deep(.home-recent) {
  margin-block: 0;
}

.home-workbench .home-main > .home-intake {
  width: 100%;
  max-width: none;
}

.home-rail {
  width: 100%;
  min-width: 0;
  margin: 0;
  align-self: stretch;
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.home-rail:empty { display: none; }
.home-workbench:has(.home-rail:empty) { grid-template-columns: minmax(0, 1fr); max-width: 860px; }

/* Keyed to the pane, not the viewport: with the resizable sidebar open, a
   1280px window leaves the pane well under 980px, and a viewport query kept
   the rail beside a request column too narrow for its own chips. */
@container chat-pane (max-width: 940px) {
  .home-workbench {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-5);
    padding-bottom: var(--space-4);
  }

}

@container chat-pane (max-width: 700px) {
  .home-workbench {
    padding-top: var(--space-3);
  }
}
</style>
