import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, screen, waitFor } from 'storybook/test'
import ChatRepoSection from '../components/ChatRepoSection.vue'
import { json, route } from './settingsAccessFixture'

const repo = { path: '/repos/ciao', branch: 'develop', dirty: false, missing: false }
const meta = {
  id: 'chat-repo-section',
  title: 'Chat/ChatRepoSection',
  component: ChatRepoSection,
  args: { repo, location: null, chatId: 'story-chat', eligible: false },
} satisfies Meta<typeof ChatRepoSection>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  play: async ({ canvas }) => {
    expect(canvas.getByRole('heading', { name: 'Repository' })).toBeTruthy()
    expect(canvas.getByText('/repos/ciao')).toBeTruthy()
    expect(canvas.getByText('clean')).toBeTruthy()
    expect(canvas.queryByRole('button', { name: 'View changes' })).toBeNull()
  },
}

export const Missing: Story = {
  args: { repo: { ...repo, missing: true } },
  play: async ({ canvas }) => {
    expect(canvas.getByRole('status').textContent).toContain('linked folder is missing')
    expect(canvas.queryByRole('button', { name: 'Copy path' })).toBeNull()
  },
}
export const Dirty: Story = {
  args: { repo: { ...repo, dirty: true } },
  play: async ({ canvas }) => { expect(canvas.getByText('uncommitted changes')).toBeTruthy() },
}

export const Worktree: Story = {
  args: { location: { path: '/worktrees/ciao', branch: 'feature', is_worktree: true }, eligible: true },
  play: async ({ canvas }) => {
    expect(canvas.getByText('/worktrees/ciao')).toBeTruthy()
    expect(canvas.getByText('worktree')).toBeTruthy()
    expect(canvas.getByRole('button', { name: 'View changes' })).toBeTruthy()
  },
}

export const DirtyOpensChanges: Story = {
  args: { repo: { ...repo, dirty: true }, eligible: true },
  parameters: { fixture: { routes: [route('GET', '/api/chats/story-chat/worktree-changes', () => json({ state: 'ready', source: 'linked_checkout', staged: '', unstaged: '', untracked: [], truncated: false }))] } },
  play: async ({ canvas, userEvent }) => {
    expect(canvas.queryByRole('button', { name: 'View changes' })).toBeNull()
    await userEvent.click(canvas.getByRole('button', { name: 'uncommitted changes' }))
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('No uncommitted changes'))
  },
}
export const CleanHidesChanges: Story = {
  args: { eligible: true },
  play: async ({ canvas }) => {
    expect(canvas.getByText('clean')).toBeTruthy()
    expect(canvas.queryByRole('button', { name: 'View changes' })).toBeNull()
  },
}
