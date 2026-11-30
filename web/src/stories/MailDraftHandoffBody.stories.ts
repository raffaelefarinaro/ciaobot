import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import NeedsYouCard from '../components/NeedsYouCard.vue'
import { CHAT_ID, chatAction, renderBody } from './needsYouFixture'

const props = { chatId: CHAT_ID, action: { ...chatAction('open', 'mail_draft_handoff'), revision: 'revision',
  draft: { from_account: 'sender@example.test', to: ['person@example.test'], cc: [], bcc: [],
    subject: 'Project update', body: 'Hello,\n\nHere is the update.', attachments: ['report.pdf'] } } }
const meta = { title: 'Chat activity/Mail draft handoff', component: NeedsYouCard, args: props } satisfies Meta<typeof NeedsYouCard>
export default meta
type Story = StoryObj<typeof meta>
export const Wide: Story = {
  render: () => renderBody(NeedsYouCard, props),
  play: async ({ canvas }) => { expect(await canvas.findByRole('button', { name: 'Copy draft' })).toBeEnabled() },
}
export const Narrow: Story = {
  render: () => renderBody(NeedsYouCard, props, { narrow: true }),
  play: async ({ canvas }) => { expect(await canvas.findByRole('button', { name: 'Continue chat' })).toBeEnabled() },
}
