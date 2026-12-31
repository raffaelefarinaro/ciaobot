// @vitest-environment jsdom

import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import TerminalKeyRow from '../TerminalKeyRow.vue'

it('swaps key sets without sending input and keeps Enter on both', async () => {
  const row = mount(TerminalKeyRow)
  const names = () => row.findAll('button').map(button => button.attributes('aria-label') ?? '')
  const click = (name: string) => row.get(`[aria-label="${name}"]`).trigger('click', { detail: 1 })
  const primary = ['Paste', 'Tab', 'Control C', 'Up arrow', 'Down arrow', 'More keys', 'Enter']
  expect(names()).toEqual(primary)
  await click('More keys')
  expect(row.emitted('press')).toBeUndefined()
  expect(row.emitted('paste')).toBeUndefined()
  expect(names()).toEqual(['Back', 'Escape', 'Left arrow', 'Right arrow', 'Control D', 'Enter'])
  for (const name of names().slice(1)) await click(name)
  await click('Back')
  expect(names()).toEqual(primary)
  for (const name of ['Tab', 'Control C', 'Up arrow', 'Down arrow', 'Enter']) await click(name)
  expect(row.emitted('press')).toEqual(
    ['escape', 'left', 'right', 'ctrl-d', 'enter', 'tab', 'ctrl-c', 'up', 'down', 'enter']
      .map(key => [key, true]),
  )
  await row.get('[aria-label="Paste"]').trigger('click', { detail: 0 })
  expect(row.emitted('paste')).toEqual([[false]])
})
