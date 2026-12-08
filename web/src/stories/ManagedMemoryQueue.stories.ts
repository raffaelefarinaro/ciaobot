import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import ManagedMemoryQueue from '../components/ManagedMemoryQueue.vue'
import { useProjectStore } from '../stores/projects'
import type { FixtureConfig } from './fixtureBoundary'
import { mountConnected, type ConnectedFixture } from './mountConnected'

// Memory · Queue · Captured activity over one declared read: three extracted
// proposals from one synthetic chat, each with a different evidence basis.
// Only the inferred one carries the Inferred tag.
const WORKSPACE = 'storybook-alpha'
const proposal = (index: number, statement: string, basis: 'user_said' | 'observed' | 'inferred') => ({
  id: `${'a'.repeat(64)}:${index}`, group_id: 'storybook-group', kind: 'chat_archive', source_id: 'storybook-chat',
  event_id: 'storybook-event', chat_id: null, statement, status: 'pending', revision: 1,
  evidence_ids: ['a'.repeat(64)], outcome: null, application_title: null, note_path: null, care_review: null, basis,
})
const page = {
  workspace: WORKSPACE, next_after: null, next_questions_after: null, note_creation_on_host: true,
  questions: [], captures: [],
  proposals: [
    proposal(0, 'Release notes go out on Fridays.', 'user_said'),
    proposal(1, 'The storybook-beta project ships from the develop branch.', 'observed'),
    proposal(2, 'The team prefers squash merges for small fixes.', 'inferred'),
  ],
}
const fixture: FixtureConfig = {
  routes: [{
    method: 'GET',
    path: `/api/memory/managed-queue?workspace=${WORKSPACE}`,
    respond: () => new Response(JSON.stringify(page), { headers: { 'Content-Type': 'application/json' } }),
  }],
}

function renderQueue() {
  return defineComponent({
    setup() {
      const host = ref<HTMLElement>()
      const connected = shallowRef<ConnectedFixture>()
      onMounted(() => {
        connected.value = mountConnected(host.value!, {
          component: ManagedMemoryQueue,
          seed: pinia => { useProjectStore(pinia).activeWorkspace = WORKSPACE },
        })
      })
      onBeforeUnmount(() => connected.value?.dispose())
      return () => h('div', { style: 'max-width: 720px' }, [h('div', { ref: host })])
    },
  })
}

const meta = {
  id: 'managed-memory-queue',
  title: 'Memory/ManagedMemoryQueue',
  component: ManagedMemoryQueue,
  tags: ['!autodocs'],
  parameters: { docs: { disable: true, story: { inline: false } }, controls: { disable: true } },
} satisfies Meta<typeof ManagedMemoryQueue>
export default meta
type Story = StoryObj<typeof meta>

export const InferredBasis: Story = {
  parameters: { fixture },
  render: () => renderQueue(),
  play: async ({ canvas, canvasElement }) => {
    await waitFor(() => expect(canvas.getByText('The team prefers squash merges for small fixes.')).toBeTruthy())
    const tags = [...canvasElement.querySelectorAll('.managed-queue-tag')]
    expect(tags.map(tag => tag.textContent)).toEqual(['Inferred'])
    expect(tags[0].closest('li')?.textContent).toContain('squash merges')
  },
}
