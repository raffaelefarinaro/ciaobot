import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import ChatStalledTurn from '../components/ChatStalledTurn.vue'
import type { StalledTurn } from '../lib/types'
import { useProjectStore } from '../stores/projects'

const CHAT = 'storybook-chat'
function card(stalled: Partial<StalledTurn>) {
  return defineComponent({ setup() {
    const pinia = createPinia(); setActivePinia(pinia)
    const store = useProjectStore(pinia)
    store.projectStreaming = { [CHAT]: true }
    store.stalledTurns = { [CHAT]: { since: '2026-08-11T09:52:00Z', step_open: false, disk: '', ...stalled } }
    return () => h(ChatStalledTurn, { chatId: CHAT })
  } })
}
const meta = { id: 'chat-stalled-turn', title: 'Chat activity/ChatStalledTurn', component: ChatStalledTurn, args: { chatId: CHAT } } satisfies Meta<typeof ChatStalledTurn>
export default meta
type Story = StoryObj<typeof meta>
export const Silent: Story = { render: () => card({}), play: async ({ canvas }) => {
  expect(canvas.getByText('This chat stopped responding')).toBeTruthy()
  expect(canvas.getByRole('button', { name: 'Stop and continue' })).toBeEnabled()
  expect(canvas.queryByText(/disk was full/)).toBeNull()
} }
export const DiskFull: Story = { render: () => card({ disk: 'was_full' }), play: async ({ canvas }) => { expect(canvas.getByText(/disk was full/)).toBeTruthy() } }
export const StepOpen: Story = { render: () => card({ step_open: true }), play: async ({ canvas }) => {
  expect(canvas.getByText('This chat may be stuck')).toBeTruthy()
  expect(canvas.getByText(/may just be slow/)).toBeTruthy()
} }
