import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, userEvent, waitFor } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { Pinia } from 'pinia'
import ProjectView from '../components/ProjectView.vue'
import { useProjectStore } from '../stores/projects'
import { mountConnected, type ConnectedFixture } from './mountConnected'
import { json, neverSettles } from './settingsGeneralFixture'

/**
 * The Project page. The page's own first load is the automations section: the
 * project and its chats come with the catalog, but the schedule read is its
 * own request. `AutomationsLoading` holds that read so the skeleton is the
 * section's real rows; `Loaded` is the same page once the row has landed.
 */
const meta = {
  id: 'project-view',
  title: 'Projects/ProjectView',
  component: ProjectView,
  args: { projectId: 'story-project' },
  tags: ['!autodocs'],
  parameters: { docs: { disable: true, story: { inline: false } }, controls: { disable: true } },
} satisfies Meta<typeof ProjectView>
export default meta
type Story = StoryObj<typeof meta>

function seedProject(pinia: Pinia): void {
  const projects = useProjectStore(pinia)
  projects.workspaces = ['personal'] as never
  projects.activeWorkspace = 'personal'
  projects.projects = [
    {
      project_id: 'story-project', name: 'Skeleton work', workspace: 'personal', is_auto: false,
      context: 'Keep loading states aligned with the finished page.',
      vault_folder: 'projects/active/skeleton-work', vault_doc_path: 'projects/active/skeleton-work/README.md',
      color: 'orange', created_at: '2026-11-01T09:00:00Z',
    },
  ] as never
  projects.chats = [
    {
      chat_id: 'story-chat-1', project_id: 'story-project', title: 'Match the provider cards',
      pending_question: JSON.stringify({ questions: [{ question: 'Which providers should appear first?', header: 'Providers' }] }),
      archived: false, local: true, created_at: '2026-11-27T09:00:00Z', last_activity_at: '2026-11-27T09:30:00Z',
    },
    {
      chat_id: 'story-chat-2', project_id: 'story-project', title: 'Check the usage tiles',
      archived: false, local: true, created_at: '2026-11-26T09:00:00Z', last_activity_at: '2026-11-26T16:00:00Z',
    },
  ] as never
}

const schedule = {
  schedule_id: 'story-schedule', title: 'Morning briefing', prompt: 'Summarise the project.',
  daily_time_utc: '08:30', timezone_name: 'Europe/Zurich', frequency: 'daily',
  workspace: 'personal', enabled: true, next_run: '2099-01-01T08:30:00Z',
  web_project_id: 'story-project', web_chat_id: null, days_of_week: [], archive_policy: 'manual',
  chat_id: 0, created_at: '2026-01-01T00:00:00Z', last_triggered_on: '', thread_id: null,
  context_label: 'Skeleton work', day_of_month: null, run_at_date: null, model: 'story-model',
  provider: 'claude', last_expected_run: null, missed: false, interval_minutes: 0,
}

function renderProject() {
  return defineComponent({
    setup() {
      const host = ref<HTMLElement>()
      const fixture = shallowRef<ConnectedFixture>()
      onMounted(() => {
        fixture.value = mountConnected(host.value!, {
          component: defineComponent({ render: () => h(ProjectView, { projectId: 'story-project' }) }),
          seed: seedProject,
        })
      })
      onBeforeUnmount(() => fixture.value?.dispose())
      return () => h('div', { style: 'container: chat-pane / inline-size' }, [h('div', { ref: host })])
    },
  })
}

const heldSchedules = { method: 'GET' as const, path: '/api/schedules', respond: neverSettles }
const loadedSchedules = { method: 'GET' as const, path: '/api/schedules', respond: () => json([schedule]) }

export const AutomationsLoading: Story = {
  parameters: { fixture: { routes: [heldSchedules] } },
  render: renderProject,
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByRole('status', { name: 'Loading automations' })).toBeTruthy()
    expect(canvasElement.querySelectorAll('[data-sk-automation-row]')).toHaveLength(2)
    // The chats are already here: only the automations section waits.
    expect(await canvas.findByText('Match the provider cards')).toBeTruthy()
    expect(canvas.queryByText('Morning briefing')).toBeNull()
  },
}

export const Loaded: Story = {
  parameters: { fixture: { routes: [loadedSchedules] } },
  render: renderProject,
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText('Morning briefing')).toBeTruthy())
    expect(canvas.queryByRole('status', { name: 'Loading automations' })).toBeNull()
    expect(canvas.getByText('Match the provider cards')).toBeTruthy()
  },
}

export const ProjectAutomations: Story = {
  parameters: { fixture: { routes: [loadedSchedules] } },
  render: renderProject,
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole('tab', { name: 'Project automations' }))
    expect(await canvas.findByRole('heading', { name: 'Automations for Skeleton work' })).toBeTruthy()
    expect(await canvas.findByText('Morning briefing')).toBeTruthy()
  },
}
