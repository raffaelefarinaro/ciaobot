import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import type { Pinia } from 'pinia'
import { defineComponent, h } from 'vue'
import HomeReviewSummary from '../components/HomeReviewSummary.vue'
import '../components/dockedWindowRows.css'
import type { Schedule } from '../lib/types'
import { useTaskStore } from '../stores/tasks'
import { openUsageRoute, statsRoutes as todayRoutes } from './homeTodayStatsFixture'
import { glanceRoutes } from './homeMemoryGlanceFixture'
import { assertFenceQuiet, json } from './homeWindowsFixture'
import { renderSeeded } from './homeIntakeFixture'
import type { CareReport } from '../lib/careReport'
import { careReports, careRoute } from './careFixture'

/** Synthetic workspace only: no real names, paths or tokens. */
const WORKSPACE = 'storybook-alpha'
const statsRoutes = (state: 'default') => [openUsageRoute(WORKSPACE), ...todayRoutes(state)]
const noEngineErrors = { method: 'GET' as const, path: '/api/runtime-issues', respond: () => json({ count: 0, workspace: WORKSPACE }) }

function failingSchedule(): Schedule {
  return {
    schedule_id: 'storybook-schedule-alpha',
    title: 'Synthetic briefing',
    prompt: 'Write the synthetic briefing',
    frequency: 'daily',
    enabled: true,
    workspace: WORKSPACE,
    last_status: 'error',
    next_run: '2026-11-19T08:00:00Z',
  } as Schedule
}

/** Each source's own loaded flags, seeded directly: the owner only reads them. */
type ReviewSeed = {
  automations?: { loaded?: boolean, schedules?: Schedule[], loadError?: string }
}

function seedReview(state: ReviewSeed) {
  return (pinia: Pinia) => {
    const tasks = useTaskStore(pinia)
    tasks.schedules = state.automations?.schedules ?? []
    tasks.schedulesLoaded = state.automations?.loaded ?? false
    tasks.scheduleLoadError = state.automations?.loadError ?? ''
  }
}

const meta = {
  id: 'home-review-summary',
  title: 'Home intake and review/HomeReviewSummary',
  component: HomeReviewSummary,
  tags: ['!autodocs'],
  // The rail is docked beside the request column unless a story drops it.
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof HomeReviewSummary>
export default meta
type Story = StoryObj<typeof meta>

// The owner's connected child (HomeTodayStats) reads the declared stats route
// for the synthetic workspace. Every play asserts the fence stays quiet.

export const Checking: Story = {
  parameters: { fixture: { routes: [noEngineErrors, ...statsRoutes('default'), ...glanceRoutes('waiting'), careRoute(careReports.complete)] } },
  render: () => renderSeeded(HomeReviewSummary, {
    label: 'Synthetic review summary while checking',
    seed: seedReview({}),
  }),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas)
    expect(canvas.getByText('Checking automations.')).toBeTruthy()
  },
}

export const Current: Story = {
  parameters: { fixture: { routes: [noEngineErrors, ...statsRoutes('default'), ...glanceRoutes('waiting'), careRoute(careReports.complete)] } },
  render: () => renderSeeded(HomeReviewSummary, {
    label: 'Synthetic review summary with nothing to review',
    seed: seedReview({
      automations: { loaded: true },
    }),
  }),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas)
    await waitFor(() => expect(canvas.getByRole('button', { name: /Workspace care/ })).toBeTruthy())
    expect(canvas.queryByRole('button', { name: /memory/i })).toBeNull()
  },
}

// A refresh failed after a successful load: the last rows stay, marked stale.
export const Stale: Story = {
  parameters: { fixture: { routes: [noEngineErrors, ...statsRoutes('default'), ...glanceRoutes('waiting'), careRoute(careReports.complete)] } },
  render: () => renderSeeded(HomeReviewSummary, {
    label: 'Synthetic review summary with a failed refresh',
    seed: seedReview({
      automations: { loaded: true, schedules: [failingSchedule()], loadError: 'Synthetic schedule refresh failed.' },
    }),
  }),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas)
    const item = canvas.getByRole('button', { name: /1 automation needs a look/ })
    expect(item.className).toContain('home-review-item--stale')
    expect(canvas.getByText(/Showing the last successful load\./)).toBeTruthy()
  },
}

// The first load failed with nothing to show: the row carries the error.
export const Failed: Story = {
  parameters: { fixture: { routes: [noEngineErrors, ...statsRoutes('default'), ...glanceRoutes('waiting'), careRoute(careReports.complete)] } },
  render: () => renderSeeded(HomeReviewSummary, {
    label: 'Synthetic review summary with a failed first load',
    seed: seedReview({
      automations: { loaded: false, loadError: 'Synthetic schedules unavailable.' },
    }),
  }),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas)
    expect(canvas.getByText('Synthetic schedules unavailable.')).toBeTruthy()
  },
}

export const AutomationAttention: Story = {
  parameters: { fixture: { routes: [noEngineErrors, ...statsRoutes('default'), ...glanceRoutes('waiting'), careRoute(careReports.complete)] } },
  render: () => renderSeeded(HomeReviewSummary, {
    label: 'Synthetic review summary with a failed automation',
    seed: seedReview({
      automations: { loaded: true, schedules: [failingSchedule()] },
    }),
  }),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas)
    const item = canvas.getByRole('button', { name: /1 automation needs a look/ })
    await waitFor(() => expect(item.className).toContain('home-review-item--attention'))
    expect(canvas.getByText(/the last run failed\./)).toBeTruthy()
  },
}

// ── Workspace care: one quiet line per state ───────────────────────────────

function careStory(report: CareReport, detail: RegExp, glyph: string, title = 'Workspace care'): Story {
  return {
    parameters: { fixture: { routes: [noEngineErrors, ...statsRoutes('default'), ...glanceRoutes('waiting'), careRoute(report)] } },
    render: () => renderSeeded(HomeReviewSummary, {
      label: 'Synthetic review summary with a Workspace care line',
      seed: seedReview({ automations: { loaded: true } }),
    }),
    play: async ({ canvas, canvasElement }) => {
      await assertFenceQuiet(canvas)
      const line = await waitFor(() => canvas.getByRole('button', { name: new RegExp(`^${title}\\b`) }))
      expect(line.textContent).toContain(title)
      expect(line.textContent).toMatch(detail)
      expect(canvasElement.querySelector(`.care-glyph--${glyph}`)).not.toBeNull()
      expect(line.className).not.toContain('home-review-item--attention')
    },
  }
}

export const CareComplete: Story = careStory(careReports.complete, /Done .* · 5 of 5 steps · 4 notes reviewed/, 'done')
export const CareNeedsYou: Story = careStory(careReports.needsYou, /4 things need you/, 'blocked', 'Care needs you')
export const CareBlocked: Story = careStory(careReports.blocked, /4 of 6 steps · 2 blocked/, 'blocked', 'Care did not finish')
export const CareInterrupted: Story = careStory(careReports.interrupted, /Interrupted · 2 of 6 steps/, 'blocked', 'Care was cut off')
export const CareRunning: Story = careStory(careReports.running, /Running now · step 3 of 6: Learnings/, 'running', 'Care is running')
// The run has not rewritten the report yet: the previous run's results stay out of the line.
export const CareRunningStale: Story = careStory(careReports.runningStale, /Running now/, 'running', 'Care is running')
export const CareNeverRun: Story = careStory(careReports.never, /Not run yet\. It runs every day\./, 'open')

// Match HomeSurface's row and divider styling in the two queue previews.
const ReviewRail = defineComponent({
  render: () => h('aside', { class: 'home-rail home-sidebar docked-window', style: 'max-width: 320px' }, [h(HomeReviewSummary)]),
})

export const CareWithCapturesOnly: Story = {
  parameters: { fixture: { routes: [noEngineErrors, ...statsRoutes('default'), ...glanceRoutes('captured'), careRoute(careReports.complete)] } },
  render: () => renderSeeded(ReviewRail, {
    label: 'Synthetic review summary with 25+ captures and no decisions',
    seed: seedReview({ automations: { loaded: true } }),
  }),
  play: async ({ canvas, canvasElement }) => {
    await assertFenceQuiet(canvas)
    expect(await canvas.findByRole('button', { name: /^Workspace care/ })).toBeTruthy()
    expect(canvasElement.querySelector('.home-memory-list')).toBeNull()
  },
}

export const CareWithQueue: Story = {
  parameters: { fixture: { routes: [noEngineErrors, ...statsRoutes('default'), ...glanceRoutes('waiting'), careRoute(careReports.blocked)] } },
  render: () => renderSeeded(ReviewRail, {
    label: 'Synthetic review summary with Workspace Care and Memory Queue',
    seed: seedReview({ automations: { loaded: true } }),
  }),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas)
    await waitFor(() => expect(canvas.getByRole('link', { name: /Memory Queue.*waiting in Unsure/i })).toBeTruthy())
    expect(canvas.queryByText('Nothing to review.')).toBeNull()
    expect(await canvas.findByRole('button', { name: /^Care did not finish/ })).toBeTruthy()
  },
}
