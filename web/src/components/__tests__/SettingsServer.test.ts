// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import SettingsServer from '../settings/SettingsServer.vue'
import type { RoutineSettings } from '../../lib/types'

const DEFAULTS = {
  server_defaults: { pwa_host: '0.0.0.0' },
  server_running: { pwa_host: '0.0.0.0' },
}

function mountCard(extra: Partial<RoutineSettings> | null, saveRoutines = vi.fn(() => Promise.resolve())) {
  const routines = extra === null ? null : ({ ...DEFAULTS, ...extra } as RoutineSettings)
  // The page shows the two cards on different tabs; most cases here exercise
  // both, so they render side by side.
  const wrapper = mount(
    () => h('div', (['network', 'source-checkout'] as const).map(section =>
      h(SettingsServer, { section, routines, routinesSaving: false, saveRoutines }))),
  )
  return { wrapper, saveRoutines }
}

describe('SettingsServer', () => {
  it('saves loopback-only as the bind address', async () => {
    const { wrapper, saveRoutines } = mountCard({ pwa_host: '' })
    const select = wrapper.findAll('select')[0]
    expect((select.element as HTMLSelectElement).value).toBe('')

    await select.setValue('127.0.0.1')
    expect(saveRoutines).toHaveBeenCalledWith({ pwa_host: '127.0.0.1' })
  })

  it('says a saved bind address waits for a restart', () => {
    const { wrapper } = mountCard({ pwa_host: '127.0.0.1' })
    expect(wrapper.text()).toContain('Restart Ciaobot to listen on 127.0.0.1')
  })

  it('keeps a custom address imported from .env selectable', () => {
    const { wrapper } = mountCard({
      pwa_host: '100.64.0.7',
      server_running: { pwa_host: '100.64.0.7' },
    })
    const select = wrapper.findAll('select')[0].element as HTMLSelectElement
    expect(select.value).toBe('100.64.0.7')
    expect(wrapper.text()).not.toContain('Restart Ciaobot to listen')
  })

  it('saves the source checkout', async () => {
    const { wrapper, saveRoutines } = mountCard({ app_repo: '' })
    await wrapper.get('input[type="text"]').setValue('/src/ciaobot')
    await wrapper.get('.checkout-row button').trigger('click')
    expect(saveRoutines).toHaveBeenCalledWith({ app_repo: '/src/ciaobot' })

  })

  it('is disabled until the settings have loaded', () => {
    const { wrapper } = mountCard(null)
    expect(wrapper.get('.checkout-row button').attributes('disabled')).toBeDefined()
    expect(wrapper.findAll('select')[0].attributes('disabled')).toBeDefined()
  })

  it('renders only the section it is given', () => {
    const props = { routines: null, routinesSaving: false, saveRoutines: vi.fn(() => Promise.resolve()) }
    const network = mount(SettingsServer, { props: { section: 'network', ...props } })
    expect(network.text()).toContain('Network access')
    expect(network.text()).not.toContain('Source checkout')
    const checkout = mount(SettingsServer, { props: { section: 'source-checkout', ...props } })
    expect(checkout.text()).toContain('Source checkout')
    expect(checkout.text()).not.toContain('Network access')
    expect(checkout.text()).not.toContain('Log level')
  })
})
