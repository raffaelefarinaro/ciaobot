import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import NeedsYouCard from '../components/NeedsYouCard.vue'
import { CHAT_ID, chatAction, renderBody } from './needsYouFixture'

const props = { chatId: CHAT_ID, action: { ...chatAction('open', 'mail_draft_handoff'), revision: 'revision',
  draft: { from_account: 'sender@example.test', to: ['person@example.test'], cc: [], bcc: [],
    subject: 'Project update', body: 'Hello,\n\nHere is the update.', attachments: ['report.pdf'] } } }
const meta = { title: 'Chat activity/Mail draft handoff', component: NeedsYouCard, args: props } satisfies Meta<typeof NeedsYouCard>
export default meta
type Story = StoryObj<typeof meta>
export const Wide: Story = {
  render: () => renderBody(NeedsYouCard, props, { clipboard: 'capture' }),
  play: async ({ canvas, userEvent }) => {
    const subject = await canvas.findByLabelText('Subject')
    await userEvent.clear(subject)
    await userEvent.type(subject, 'Edited update')
    await userEvent.click(await canvas.findByRole('button', { name: 'Copy draft' }))
    await waitFor(() => expect((canvas.getByLabelText('Fixture clipboard') as HTMLTextAreaElement).value).toContain('Subject: Edited update'))
    expect((canvas.getByLabelText('Fixture clipboard') as HTMLTextAreaElement).value).toContain('[ ] report.pdf')
    expect(canvas.queryByRole('button', { name: /^send$/i })).toBeNull()
    expect(canvas.queryByRole('alert')).toBeNull()
  },
}
export const Narrow: Story = {
  render: () => renderBody(NeedsYouCard, props, { narrow: true, clipboard: 'capture' }),
  play: async ({ canvas, userEvent }) => {
    const body = await canvas.findByLabelText('Body')
    await userEvent.clear(body)
    await userEvent.type(body, 'Edited on phone')
    await userEvent.click(await canvas.findByRole('button', { name: 'Copy draft' }))
    await waitFor(() => expect((canvas.getByLabelText('Fixture clipboard') as HTMLTextAreaElement).value).toContain('Edited on phone'))
    expect(canvas.getByRole('button', { name: 'Continue chat' })).toBeEnabled()
    expect(canvas.queryByRole('alert')).toBeNull()
  },
}
