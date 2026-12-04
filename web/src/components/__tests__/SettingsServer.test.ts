// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import SettingsServer from '../settings/SettingsServer.vue'
import type { RoutineSettings } from '../../lib/types'

const DEFAULTS = {
  server_defaults: { log_level: 'info', log_levels: ['debug', 'info', 'warning', 'error'] },
  server_running: { log_level: 'info' },
}

function mountCard(extra: Partial<RoutineSettings> | null, saveRoutines = vi.fn(() => Promise.resolve())) {
  const routines = extra === null ? null : ({ ...DEFAULTS, ...extra } as RoutineSettings)
  const wrapper = mount(SettingsServer, { props: { routines, routinesSaving: false, saveRoutines } })
  return { wrapper, saveRoutines }
}

/** Developer is a closed disclosure; its fields exist only once it is open. */
async function expandDeveloper(wrapper: ReturnType<typeof mountCard>['wrapper']) {
  await wrapper.get('button.developer-toggle').trigger('click')
}

describe('SettingsServer', () => {
  it('has no bind-address control: the engine always listens on every interface', async () => {
    const { wrapper } = mountCard({})
    await expandDeveloper(wrapper)
    expect(wrapper.text()).not.toContain('Network access')
    expect(wrapper.text()).not.toContain('Listen on')
    expect(wrapper.findAll('select')).toHaveLength(1)
  })

  it('saves the source checkout and the log level', async () => {
    const { wrapper, saveRoutines } = mountCard({ app_repo: '' })
    await expandDeveloper(wrapper)
    await wrapper.get('input[type="text"]').setValue('/src/ciaobot')
    await wrapper.get('.checkout-row button').trigger('click')
    expect(saveRoutines).toHaveBeenCalledWith({ app_repo: '/src/ciaobot' })

    await wrapper.get('select').setValue('debug')
    expect(saveRoutines).toHaveBeenCalledWith({ log_level: 'debug' })
  })

  it('says a saved log level waits for a restart', async () => {
    const { wrapper } = mountCard({ log_level: 'debug' })
    await expandDeveloper(wrapper)
    expect(wrapper.text()).toContain('Restart Ciaobot to log at debug')
  })

  it('is disabled until the settings have loaded', async () => {
    const { wrapper } = mountCard(null)
    await expandDeveloper(wrapper)
    expect(wrapper.get('.checkout-row button').attributes('disabled')).toBeDefined()
    expect(wrapper.get('select').attributes('disabled')).toBeDefined()
  })
})
