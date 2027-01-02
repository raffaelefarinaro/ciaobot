import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, userEvent, waitFor } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import CapturedActivity from '../components/CapturedActivity.vue'
import { useProjectStore } from '../stores/projects'
import type { FixtureConfig } from './fixtureBoundary'
import { mountConnected, type ConnectedFixture } from './mountConnected'

// Memory · Captured activity over one declared read of synthetic excerpts.
const WORKSPACE = 'storybook-alpha'
const row = (id: string, title: string | null, extra: object = {}) => ({
  id: id.repeat(64), kind: 'chat_archive', evidence: 'Start with the file in the folder.', title, project: 'Garden Club',
  chat_id: 'storybook-chat', captured_at: '2027-01-02T10:00:00+00:00', check: 'automatic', check_reason: null, provider: 'claude',
  messages: [{ reply: '', text: 'Start with the file in the folder.' }], ...extra,
})
const page = {
  workspace: WORKSPACE, next_after: null, manual: 2, waiting: 3, history: 1, care_paused: false,
  last_check: { at: '2027-01-02T06:04:00+00:00', checked: 30, with_suggestions: 4 },
  captures: [
    row('a', 'Plan the spring newsletter', { check: 'manual', check_reason: 'unsupported', provider: 'codex' }),
    row('b', null, {
      kind: 'external_care', project: null, chat_id: null, messages: null, check: 'manual', check_reason: 'linked', provider: null,
      evidence: 'Workspace Care sampled a linked note. Choose Read linked evidence to review it here.',
    }),
    row('c', 'Compare shelf quotes', { project: 'Home Office', messages: [
      { reply: '', text: 'The supplier sent a new quote for the shelves. Compare it with the one from November.\n\nThe November one included delivery and this one does not, so add that before you compare. The left wall is 2.38 m and not 2.40 m, so check that the wide version still fits. If it does not, look at the version with the adjustable side panel and tell me what it costs with the same finish.' },
      { reply: 'Both quotes are in the table. The wide version fits with 1 cm to spare, and the adjustable side panel adds €40.', text: 'which one is cheaper in total?' },
      { reply: 'The second quote is €35 cheaper once delivery is added to the first. Do you want the first, which arrives a week sooner, or the second?', text: 'go with the second' },
      { reply: 'Here is a draft email confirming the order.', text: 'Make it less formal' },
    ] }),
    row('d', 'Fix the booking form on mobile', { project: 'Studio Website', check: 'retrying' }),
    row('e', 'Translate the workshop page', { messages: null, chat_id: null }),
  ],
}
const fixture: FixtureConfig = {
  routes: [{
    method: 'GET',
    path: `/api/memory/managed-queue?workspace=${WORKSPACE}&activity=1`,
    respond: () => new Response(JSON.stringify(page), { headers: { 'Content-Type': 'application/json' } }),
  }],
}

const meta = {
  id: 'captured-activity',
  title: 'Memory/CapturedActivity',
  component: CapturedActivity,
  tags: ['!autodocs'],
  parameters: { docs: { disable: true, story: { inline: false } }, controls: { disable: true } },
} satisfies Meta<typeof CapturedActivity>
export default meta
type Story = StoryObj<typeof meta>

export const Backlog: Story = {
  parameters: { fixture },
  render: () => defineComponent({
    setup() {
      const host = ref<HTMLElement>()
      const connected = shallowRef<ConnectedFixture>()
      onMounted(() => {
        connected.value = mountConnected(host.value!, {
          component: CapturedActivity,
          seed: pinia => { useProjectStore(pinia).activeWorkspace = WORKSPACE },
        })
      })
      onBeforeUnmount(() => connected.value?.dispose())
      return () => h('div', { style: 'container: chat-pane / inline-size' }, [h('div', { ref: host })])
    },
  }),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText('Compare shelf quotes')).toBeTruthy())
    await userEvent.click(canvas.getByText('Compare shelf quotes'))
    await expect(canvas.getByText('which one is cheaper in total?')).toBeVisible()
    await userEvent.click(canvas.getByText('Show all 4 messages'))
    await expect(canvas.getByText('Make it less formal')).toBeVisible()
  },
}
