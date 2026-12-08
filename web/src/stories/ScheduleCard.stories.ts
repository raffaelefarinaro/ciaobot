import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { Pinia } from 'pinia'
import ChatTurnActivity from '../components/ChatTurnActivity.vue'
import ScheduleCard from '../components/ScheduleCard.vue'
import { useTaskStore } from '../stores/tasks'
import type { ChatMessage, Schedule } from '../lib/types'
import { mountConnected, type ConnectedFixture } from './mountConnected'
import { json, neverSettles } from './settingsGeneralFixture'

/**
 * A schedule the agent saved, as a card under the turn's Activity line. The card
 * names the schedule (`lib/scheduleCard.ts`); its title, cadence, next run and
 * switch come from the seeded schedules list, as they do in the app. A card the
 * list does not hold re-reads `GET /api/schedules` once before saying Removed.
 */

const meta = {
  id: 'schedule-card',
  title: 'Chat activity/ScheduleCard',
  component: ScheduleCard,
  args: { card: { id: 'storybook-alpha', action: 'create', title: 'Morning inbox digest' } },
  tags: ['!autodocs'],
  parameters: { docs: { disable: true, story: { inline: false } }, controls: { disable: true } },
} satisfies Meta<typeof ScheduleCard>
export default meta
type Story = StoryObj<typeof meta>

// The next Mon-Fri 08:30 UTC: the instant the fixture's cadence names, so the card's
// cadence and next run agree (both are shown in the browser's zone).
function nextWeekdayRun(): string {
  const next = new Date()
  next.setUTCHours(8, 30, 0, 0)
  while (next.getTime() <= Date.now() || next.getUTCDay() === 0 || next.getUTCDay() === 6) next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString()
}
const live = (overrides: Partial<Schedule> = {}) => ({
  schedule_id: 'storybook-alpha', title: 'Morning inbox digest', prompt: 'Summarise new mail in the synthetic inbox.',
  daily_time_utc: '08:30', timezone_name: 'UTC', frequency: 'weekly', days_of_week: ['mon', 'tue', 'wed', 'thu', 'fri'],
  workspace: 'personal', enabled: true, next_run: nextWeekdayRun(), web_project_id: 'storybook-project', web_chat_id: null,
  archive_policy: 'manual', chat_id: 0, created_at: '2026-01-01T00:00:00Z', last_triggered_on: '', thread_id: null,
  context_label: 'General', day_of_month: null, run_at_date: null, model: '', last_expected_run: null, missed: false,
  interval_minutes: 0, ...overrides,
}) as Schedule

const steps: ChatMessage[] = [
  { role: 'system', content: '⚙ mcp__ciaobot__schedule create', tool_name: '_activity', timestamp: '' },
  { role: 'system', content: 'Morning inbox digest', tool_name: '_schedule', timestamp: '',
    schedule: { id: 'storybook-alpha', action: 'create', title: 'Morning inbox digest' } },
]

const Turn = defineComponent({
  render: () => h(ChatTurnActivity, {
    steps, open: false, outputsId: 'outputs-story', thinkingExpanded: false, durationMs: 18_000,
    renderMarkdown: (s: string) => s, renderActivityLine: (s: string) => s,
  }),
})

function turn(seed: (pinia: Pinia) => void, width?: number) {
  return () => defineComponent({
    setup() {
      const host = ref<HTMLElement>()
      const fixture = shallowRef<ConnectedFixture>()
      onMounted(() => {
        fixture.value = mountConnected(host.value!, {
          component: Turn, seed,
          routerRoutes: [{ path: '/schedules/:scheduleId', component: defineComponent({ render: () => h('p', 'Synthetic schedule') }) }],
        })
      })
      onBeforeUnmount(() => fixture.value?.dispose())
      return () => h('div', { style: `padding: 16px; ${width ? `max-width: ${width}px` : 'max-width: 760px'}` }, [h('div', { ref: host })])
    },
  })
}

const seedWith = (rows: Schedule[]) => (pinia: Pinia) => {
  const tasks = useTaskStore(pinia)
  tasks.schedules = rows
  tasks.schedulesLoaded = true
}
const list = (respond: () => Response | Promise<never>) => ({ method: 'GET' as const, path: '/api/schedules', respond })

export const Active: Story = {
  render: turn(seedWith([live()])),
  play: async ({ canvas }) => {
    expect(await canvas.findByRole('switch')).toHaveAttribute('aria-checked', 'true')
    expect(canvas.getByRole('link', { name: /Morning inbox digest/ })).toHaveAttribute('href', '/schedules/storybook-alpha')
  },
}
export const Paused: Story = {
  render: turn(seedWith([live({ enabled: false, next_run: null })])),
  play: async ({ canvas }) => {
    expect(await canvas.findByRole('switch')).toHaveAttribute('aria-checked', 'false')
    expect(canvas.getByText(/Paused/)).toBeTruthy()
  },
}
export const Removed: Story = {
  parameters: { fixture: { routes: [list(() => json([]))] } },
  render: turn(seedWith([])),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText(/Removed/)).toBeTruthy())
    expect(canvas.queryByRole('switch')).toBeNull()
    expect(canvas.queryByRole('link')).toBeNull()
  },
}
export const Loading: Story = {
  parameters: { fixture: { routes: [list(neverSettles)] } },
  render: turn(() => {}),
  play: async ({ canvas }) => {
    expect(await canvas.findByText(/Checking schedule/)).toBeTruthy()
    expect(canvas.queryByRole('switch')).toBeNull()
  },
}
export const Unavailable: Story = {
  parameters: { fixture: { routes: [list(() => json({ error: 'Synthetic schedule failure' }, 503))] } },
  render: turn(() => {}),
  play: async ({ canvas }) => {
    expect(await canvas.findByText(/Could not load automations/)).toBeTruthy()
  },
}
export const ActiveNarrow: Story = {
  render: turn(seedWith([live()]), 390),
  play: async ({ canvas }) => { expect(await canvas.findByRole('switch')).toBeTruthy() },
}
