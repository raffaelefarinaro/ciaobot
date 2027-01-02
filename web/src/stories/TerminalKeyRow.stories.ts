import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, fn, waitFor } from 'storybook/test'
import { h } from 'vue'
import TerminalKeyRow from '../components/TerminalKeyRow.vue'

// Exercise the production container query even in a wide desktop workshop.
const meta = {
  id: 'terminal-key-row',
  title: 'Terminal/TerminalKeyRow',
  component: TerminalKeyRow,
  tags: ['!autodocs'],
  args: { disabled: false, onPress: fn(), onPaste: fn() },
  render: (args) => () => h('div', { style: { containerType: 'inline-size', width: '320px' } }, [h(TerminalKeyRow, args)]),
} satisfies Meta<typeof TerminalKeyRow>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  play: async ({ args, canvas, userEvent }) => {
    const buttons = canvas.getAllByRole('button')
    expect(buttons).toHaveLength(7)
    for (const button of buttons) {
      expect(button.offsetTop).toBe(buttons[0]!.offsetTop)
      expect(button.offsetWidth).toBeGreaterThanOrEqual(44)
      expect(button.offsetHeight).toBeGreaterThanOrEqual(44)
    }
    const before = document.activeElement
    await userEvent.click(canvas.getByRole('button', { name: 'Paste' }))
    expect(args.onPaste).toHaveBeenCalledWith(true)
    await userEvent.click(canvas.getByRole('button', { name: 'More keys' }))
    expect(args.onPress).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(before)
    const escape = canvas.getByRole('button', { name: 'Escape' })
    expect(escape).toBeEnabled()
    // A tap must not take the focus from the shell: pointerdown and mousedown
    // are prevented, so the focus stays where it was and the click still fires.
    await userEvent.click(escape)
    expect(args.onPress).toHaveBeenCalledWith('escape', true)
    expect(document.activeElement).toBe(before)
  },
}

export const Disabled: Story = {
  args: { disabled: true, onPress: fn() },
  play: async ({ args, canvas, userEvent }) => {
    const more = canvas.getByRole('button', { name: 'More keys' })
    expect(more).toBeDisabled()
    expect(canvas.getByRole('button', { name: 'Control C' })).toBeDisabled()
    await userEvent.click(more)
    expect(canvas.queryByRole('button', { name: 'Escape' })).toBeNull()
    expect(args.onPress).not.toHaveBeenCalled()
  },
}

// A keyboard activation (Enter on a focused key) is reported as not a pointer,
// and the focus stays on the key so the key can be pressed again.
export const KeyboardFocus: Story = {
  play: async ({ args, canvas, userEvent }) => {
    const up = canvas.getByRole('button', { name: 'Up arrow' })
    up.focus()
    await waitFor(() => expect(document.activeElement).toBe(up))
    await userEvent.keyboard('{Enter}')
    expect(args.onPress).toHaveBeenCalledWith('up', false)
    expect(document.activeElement).toBe(up)
    canvas.getByRole('button', { name: 'More keys' }).focus()
    await userEvent.keyboard('{Enter}')
    expect(canvas.getByRole('button', { name: 'Back' })).toHaveFocus()
    await userEvent.keyboard(' ')
    expect(canvas.getByRole('button', { name: 'More keys' })).toHaveFocus()
    expect(args.onPress).toHaveBeenCalledTimes(1)
  },
}
