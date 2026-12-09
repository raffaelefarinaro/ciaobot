import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import { defineComponent, h } from 'vue'
import PaneHeader from '../components/PaneHeader.vue'
import { assertQuietFence, connectedOwnerStory, seedInbox } from './notificationInboxFixture'
import { headerHistory } from './headerHistoryFixture'

const meta = { id: 'pane-header', title: 'Chat/PaneHeader', component: PaneHeader } satisfies Meta<typeof PaneHeader>
export default meta
type Story = StoryObj<typeof meta>
const header = (withTitle: boolean) => defineComponent({ render: () => h(PaneHeader, { pageTag: 'settings', phoneOverflow: withTitle }, withTitle ? { title: () => h('h1', 'Example chat'), actions: () => h('button', 'Action') } : {}) })
export const Page: Story = {
  render: () => connectedOwnerStory({ component: header(false), seed: pinia => seedInbox(pinia), label: 'pane header' }),
  play: async ({ canvas }) => { await assertQuietFence(canvas); expect(canvas.getByRole('heading', { name: 'settings' })).toBeTruthy() },
}
export const Titled: Story = {
  render: () => connectedOwnerStory({ component: header(true), seed: pinia => seedInbox(pinia), label: 'pane header' }),
  play: async ({ canvas }) => { await assertQuietFence(canvas); expect(canvas.getByRole('heading', { name: 'Example chat' })).toBeTruthy(); expect(canvas.getByRole('button', { name: 'Action' })).toBeTruthy() },
}
export const Phone: Story = {
  globals: { viewport: { value: 'narrow' } },
  render: () => connectedOwnerStory({ component: header(true), seed: pinia => seedInbox(pinia), label: 'pane header' }),
  play: async ({ canvas, userEvent }) => {
    await assertQuietFence(canvas)
    const sidebar = canvas.getByRole('button', { name: 'Open sidebar' })
    await userEvent.tab()
    expect(document.activeElement).toBe(sidebar)
    expect(sidebar.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
  },
}

// An open item (a chat, an automation, a project): a title and no page tag. On
// a phone that is one row - menu button, title, actions - not a lead row with
// the title wrapped onto a second one (`.pane-header--item`).
const itemHeader = defineComponent({
  render: () => h(PaneHeader, { phoneOverflow: true }, {
    title: () => h('div', { class: 'header-left' }, [h('h1', { class: 'pane-title' }, 'Weekly invoices from the shared drive, reconciled against the ledger')]),
    actions: () => h('button', { class: 'btn-icon', 'aria-label': 'More actions' }, '⋯'),
  }),
})
export const PhoneItem: Story = {
  globals: { viewport: { value: 'narrow' } },
  render: () => connectedOwnerStory({ component: itemHeader, seed: pinia => seedInbox(pinia), label: 'pane header' }),
  play: async ({ canvas, canvasElement }) => {
    await assertQuietFence(canvas)
    const header = canvasElement.querySelector('.pane-header') as HTMLElement
    expect(header.classList.contains('pane-header--item')).toBe(true)
    const centre = (el: Element) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }
    const menu = canvas.getByRole('button', { name: 'Open sidebar' })
    const title = canvas.getByRole('heading', { name: /Weekly invoices/ })
    const more = canvas.getByRole('button', { name: 'More actions' })
    // One row: the title sits between the two controls, not beneath them.
    expect(Math.abs(centre(title) - centre(menu))).toBeLessThan(12)
    expect(Math.abs(centre(more) - centre(menu))).toBeLessThan(2)
    expect(title.getBoundingClientRect().left).toBeGreaterThanOrEqual(menu.getBoundingClientRect().right)
    expect(title.getBoundingClientRect().right).toBeLessThanOrEqual(more.getBoundingClientRect().left)
    expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth)
  },
}

export const History: Story = {
  globals: { viewport: { value: 'narrow' } },
  render: () => headerHistory(header(false)),
  play: async ({ canvas, userEvent }) => {
    await waitFor(() => expect(canvas.getByTestId('history-ready').textContent).toBe('ready'))
    await userEvent.click(canvas.getByRole('button', { name: 'Back to Home' }))
    await waitFor(() => expect(canvas.getByTestId('history-route').textContent).toBe('/'))
  },
}
