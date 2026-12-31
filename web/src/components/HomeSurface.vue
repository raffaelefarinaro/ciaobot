<template>
  <div ref="root" class="empty-state">
    <div class="home-workbench">
      <div class="home-main">
        <HomeIntake ref="intake" />
        <HousekeepingStrip v-if="needsStrip" />
        <HomeNoticeReopen />
        <HomeOnboardingResume />
        <HomeWelcomeCard v-if="welcome?.pending" />
        <HomeSetupCard />
        <HomeRecentChats ref="homeRecentRef" :pinned="phone ? [] : chatPins" @choose-new-chat="emit('choose-new-chat', $event)" />
      </div>
      <aside class="home-rail home-sidebar docked-window" :aria-label="t('Home')">
        <HomePins v-if="projects.bootstrapped && projects.activeWorkspace"
          :key="projects.activeWorkspace" :workspace="projects.activeWorkspace" @pins="chatPins = $event" />
        <HomeReviewSummary :collapsible="stacked" />
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { t } from '@/i18n'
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
import './dockedWindowRows.css'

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
const root = ref<HTMLElement>()
const phone = ref(typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth <= 767)
// The sidebar stacks below the chats at the same pane width as the CSS
// container query; its At a glance section then folds like the phone sidebar.
const stacked = ref(typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth <= 940)
const chatPins = ref<string[]>([])
watch(() => projects.activeWorkspace, () => { chatPins.value = [] }, { flush: 'sync' })
let phoneMedia: MediaQueryList | undefined
let paneObserver: ResizeObserver | undefined
function onPhoneMedia(event: MediaQueryListEvent) { phone.value = event.matches }
function measurePane(width: number) { if (width > 0) stacked.value = width <= 940 }
onBeforeUnmount(() => {
  phoneMedia?.removeEventListener('change', onPhoneMedia)
  paneObserver?.disconnect()
})
const route = useRoute()
const { pendingReveal } = useHomeNoticeWindows()
// Keep the strip mounted after the last action so it can announce its outcome
// and restore focus. A notice link needs the strip even when the list is empty.
const needsStrip = computed<boolean>(shown => shown || route.query.notice !== undefined || !!pendingReveal.value
  || housekeeping.actions.length > 0 || housekeeping.healthErrors.length > 0)
const { status: welcome, ensureStatus } = useWelcome()
onMounted(() => {
  if (typeof window.matchMedia === 'function') {
    phoneMedia = window.matchMedia('(max-width: 767px)')
    phone.value = phoneMedia.matches
    phoneMedia.addEventListener('change', onPhoneMedia)
  }
  const pane = (root.value?.closest('.chat-body') as HTMLElement | null) ?? root.value
  if (pane) {
    measurePane(pane.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'function') {
      paneObserver = new ResizeObserver(([entry]) => { measurePane(entry.contentRect.width) })
      paneObserver.observe(pane)
    }
  }
  housekeeping.init()
  void ensureStatus()
})

const emit = defineEmits<{ 'choose-new-chat': [workspace: string] }>()
const homeRecentRef = ref<InstanceType<typeof HomeRecentChats> | null>(null)
const intake = ref<InstanceType<typeof HomeIntake> | null>(null)
defineExpose({
  voiceActions: computed(() => intake.value?.voiceActions),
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
  /* Keep the quiet rows' gutter highlight inside this column without moving
     the content: the padding and matching negative margin cancel out. */
  margin-inline: calc(2px - var(--space-3));
  padding-inline: calc(var(--space-3) - 2px);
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
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  margin: 0;
  align-self: start;
  display: flex;
  flex-direction: column;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg2);
  box-shadow: 0 12px 32px -14px rgb(0 0 0 / 45%);
  font-size: var(--text-sm);
  color: var(--fg);
}

:global(:root.theme-light .home-rail) {
  box-shadow: 0 10px 28px -14px rgb(26 26 46 / 28%);
}

/* HomePins also renders its Add dialog between the two sections. */
.home-rail > :deep(.home-pins ~ .home-review-summary) {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}

/* Keyed to the pane, not the viewport: with the resizable sidebar open, a
   1280px window can leave the pane under 940px, and a viewport query kept
   the rail beside a request column too narrow for its own chips. */
@container chat-pane (max-width: 940px) {
  .home-workbench {
    grid-template-columns: minmax(0, 1fr);
    max-width: 860px;
    gap: var(--space-5);
    padding-bottom: var(--space-4);
  }

}

@container chat-pane (max-width: 700px) {
  .home-workbench {
    padding-top: var(--space-3);
  }
}
@media (max-width: 767px) {
  .home-rail > :deep(.home-pins) { display: none; }
  .home-rail > :deep(.home-pins ~ .home-review-summary) {
    margin-top: 0;
    padding-top: 0;
    border-top: 0;
  }
}
</style>
