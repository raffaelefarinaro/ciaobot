import type { Meta, StoryObj } from '@storybook/vue3-vite'
import type { Pinia } from 'pinia'
import { defineComponent, h } from 'vue'
import ArchiveSuggestion from '../components/ArchiveSuggestion.vue'
import HomeRecentChats from '../components/HomeRecentChats.vue'
import { useProjectStore } from '../stores/projects'
import { connectedRender, json } from './settingsGeneralFixture'

const meta = {
  id: 'archive-suggestion',
  title: 'Chat/ArchiveSuggestion',
  component: ArchiveSuggestion,
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true },
    controls: { disable: true },
    fixture: {
      routes: [{ method: 'GET', path: '/api/tasks?workspace=story-archive', respond: () => json({ tasks: [] }) }],
    },
  },
} satisfies Meta<typeof ArchiveSuggestion>
export default meta
type Story = StoryObj<typeof meta>

function seed(pinia: Pinia) {
  const store = useProjectStore(pinia)
  store.bootstrapped = true
  store.workspaces = [{ name: 'story-archive', color: 'orange' }] as never
  store.activeWorkspace = 'story-archive'
  store.projects = [{ workspace: 'story-archive', project_id: 'story', name: 'General' }] as never
  store.chats = [
    ['Launch email', 'Scheduled for Tuesday at 09:00. The launch email is ready to go.'],
    ['Venue shortlist', 'Booked the riverside room for 60 guests.'],
    ['Newsletter subject lines', 'Chose “A better way to plan your week”.'],
    ['Train tickets', 'Saved the 09:15 departure to the itinerary.'],
  ].map(([title, last_snippet], i) => ({
    chat_id: `archive-example-${i}`, title, last_snippet, project_id: 'story', archived: false,
    last_read_at: new Date().toISOString(), archive_suggested: i === 0, archive_eligible: true,
    last_activity_at: new Date(Date.now() - [0, 32, 48, 73][i] * 86_400_000).toISOString(),
  })) as never
  store.updateChat = async id => {
    Object.assign(store.chatById(id)!, { archive_suggested: false, archive_eligible: false })
  }
  store.archiveChat = async id => { store.chatById(id)!.archived = true }
}

const Answer = defineComponent({
  setup() {
    const store = useProjectStore()
    return () => {
      const chat = store.chats[0]
      return h('div', [h('p', chat.last_snippet), h(ArchiveSuggestion, { chat })])
    }
  },
})

export const Inline: Story = { render: () => connectedRender({ component: Answer, seed, width: 660 }) }
export const Weekly: Story = {
  render: () => connectedRender({
    component: HomeRecentChats, seed, width: 660,
    reset: () => localStorage.removeItem('ciao.home.story-archive.archiveReview'),
  }),
}
