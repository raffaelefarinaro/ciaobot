import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, userEvent } from 'storybook/test'
import HomeArtifactPicker from '../components/HomeArtifactPicker.vue'

const meta = {
  id: 'home-pin-picker',
  title: 'Home/Add to Home',
  component: HomeArtifactPicker,
  tags: ['!autodocs'],
  args: {
    busy: false,
    items: [
      { key: 'task:1', kind: 'Task', title: 'Check returns', meta: '', detail: '', path: '/tasks' },
      { key: 'chat:1', kind: 'Chat', title: 'Review returns', meta: '', detail: '', path: '/chat/one' },
      { key: 'artifact:1', kind: 'Artifact', title: 'Weekly orders', meta: '', detail: '', path: '/artifacts/one' },
    ],
  },
} satisfies Meta<typeof HomeArtifactPicker>
export default meta

export const Search: StoryObj<typeof meta> = {
  decorators: [() => ({ template: '<div style="max-width:320px"><story /></div>' })],
  play: async ({ canvas }) => {
    await userEvent.type(canvas.getByRole('searchbox'), 'returns')
    expect(canvas.queryByText('Weekly orders')).toBeNull()
    await userEvent.click(canvas.getByRole('button', { name: 'Task' }))
    expect(canvas.queryByText('Review returns')).toBeNull()
    expect(canvas.getByText('Check returns')).toBeTruthy()
  },
}
