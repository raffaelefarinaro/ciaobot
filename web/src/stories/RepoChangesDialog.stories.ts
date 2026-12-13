import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, screen, waitFor } from 'storybook/test'
import RepoChangesDialog from '../components/RepoChangesDialog.vue'
import { held, json, route } from './settingsAccessFixture'

const meta = {
  id: 'repo-changes-dialog',
  title: 'Chat/RepoChangesDialog',
  component: RepoChangesDialog,
  args: { open: true, chatId: 'story-chat', title: 'Changes · ciao', subtitle: 'develop · /repos/ciao' },
} satisfies Meta<typeof RepoChangesDialog>
export default meta
type Story = StoryObj<typeof meta>

const changes = (respond: () => Response | Promise<never>) => ({ fixture: { routes: [route('GET', '/api/chats/story-chat/worktree-changes', respond)] } })
const PATCH = (sign: string, text: string) => `diff --git a/src/app.ts b/src/app.ts\nindex 1111111..2222222 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n keep\n${sign}${text}\n`

export const Loading: Story = {
  parameters: changes(held),
  play: async () => { await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Loading checkout changes')) },
}
export const Error: Story = {
  parameters: changes(() => json({ error: 'Unavailable' }, 503)),
  play: async () => {
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not read checkout changes'))
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  },
}
export const Empty: Story = {
  parameters: changes(() => json({ state: 'ready', source: 'linked_checkout', staged: '', unstaged: '', untracked: [], truncated: false })),
  play: async () => { await waitFor(() => expect(screen.getByRole('status').textContent).toContain('No uncommitted changes')) },
}
export const Changes: Story = {
  parameters: changes(() => json({ state: 'ready', source: 'worktree', staged: PATCH('+', 'staged line'), unstaged: PATCH('-', 'old line'), untracked: ['new.txt'], truncated: true })),
  play: async () => {
    await waitFor(() => expect(screen.getByText('staged line')).toBeTruthy())
    expect(screen.getByText('old line')).toBeTruthy()
    expect(screen.getByText('new.txt')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('truncated')
  },
}
export const Unavailable: Story = {
  parameters: changes(() => json({ state: 'unavailable', reason: 'unsupported_checkout' })),
  play: async () => { await waitFor(() => expect(screen.getByRole('status').textContent).toContain('cannot be read safely')) },
}
