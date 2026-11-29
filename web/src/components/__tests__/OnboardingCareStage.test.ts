// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import OnboardingCareStage from '../onboarding/OnboardingCareStage.vue'
import { api } from '../../lib/api'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), patch: vi.fn() } }))

const context = { target: { kind: 'installation' as const }, workspace: 'personal', revision: 1, provisioned: true }
const routine = {
  schedule_id: 'system-memory-curation@personal', title: 'Workspace care', prompt: 'unchanged prompt', frequency: 'weekly',
  enabled: true, timezone_name: 'UTC', daily_time_utc: '06:00', scope: 'system',
}
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone

beforeEach(() => { setActivePinia(createPinia()); vi.resetAllMocks() })

const save = (wrapper: ReturnType<typeof mount>) => (wrapper.vm as unknown as { save: () => Promise<boolean> }).save()
const loaded = (wrapper: ReturnType<typeof mount>) => vi.waitFor(() => expect(wrapper.text()).toContain('Current schedule'))
const state = (wrapper: ReturnType<typeof mount>) => wrapper.emitted('state')?.at(-1)?.[0]

describe('OnboardingCareStage', () => {
  it('explains care and shows the schedule the engine has, without proposing a change', async () => {
    vi.mocked(api.get).mockResolvedValue([routine])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    expect(wrapper.text()).toContain('Workspace care is a daily tidy-up')
    expect(wrapper.text()).toContain('only while Ciaobot is running on this computer')
    expect(wrapper.text()).toContain('Daily at 06:00 UTC')
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('06:00')
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('UTC')
    // No answer about this computer is selected for the person.
    expect(wrapper.findAll<HTMLInputElement>('input[name="availability"]').some(input => input.element.checked)).toBe(false)
    expect(wrapper.text()).toContain('No change to the schedule on record. Continue keeps it as it is.')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true, dirty: false })
    expect(wrapper.find('button').exists()).toBe(false)
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('shows a stored time in another zone and writes nothing on Continue', async () => {
    vi.mocked(api.get).mockResolvedValue([{ ...routine, daily_time_utc: '05:30', timezone_name: 'America/New_York' }])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('05:30')
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('America/New_York')
    expect(wrapper.text()).toContain('Daily at 05:30 America/New_York')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true, dirty: false })
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('commits an edited time and timezone to the existing care row when Continue saves', async () => {
    vi.mocked(api.get).mockResolvedValue([routine])
    vi.mocked(api.patch).mockResolvedValue({ ...routine, daily_time_utc: '09:15', timezone_name: 'Europe/Paris' })
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    await wrapper.get('input[type="time"]').setValue('09:15')
    await wrapper.get('input[name="timezone"]').setValue('Europe/Paris')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: true, canContinue: true })
    expect(wrapper.text()).toContain('Proposed schedule: daily at 09:15 Europe/Paris. Not saved yet; Continue saves this change.')
    // The schedule on record is still the one the engine answered with.
    expect(wrapper.text()).toContain('Daily at 06:00 UTC')
    expect(api.patch).not.toHaveBeenCalled()

    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenCalledWith('/api/schedules/system-memory-curation@personal', { time: '09:15', timezone: 'Europe/Paris' })
    expect(api.patch).toHaveBeenCalledOnce()
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: false })
    expect(wrapper.text()).toContain('Daily at 09:15 Europe/Paris')
    expect(wrapper.text()).toContain('No change to the schedule on record')
    // Saving again with nothing new writes nothing more.
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenCalledOnce()
  })

  it('does not dead-end when the installation has no care routine, and creates nothing', async () => {
    vi.mocked(api.get).mockResolvedValue([])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('No Workspace care routine is installed for this workspace'))
    expect(wrapper.text()).toContain('Nothing was created')
    expect(wrapper.find('input[type="time"]').exists()).toBe(false)
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('does not claim a routine is missing while the read is still in flight', async () => {
    vi.mocked(api.get).mockImplementation(() => new Promise(() => {}))
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await flushPromises()

    expect(wrapper.text()).toContain('Reading the care schedule')
    expect(wrapper.text()).not.toContain('No Workspace care routine is installed')
    expect(wrapper.find('input[type="time"]').exists()).toBe(false)
  })

  it('reports a failed read without claiming a schedule or a default', async () => {
    vi.mocked(api.get).mockRejectedValue(new Error('offline'))
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('offline')
    expect(wrapper.text()).not.toContain('No Workspace care routine is installed')
    expect(wrapper.text()).not.toContain('07:00')
    expect(wrapper.find('input[type="time"]').exists()).toBe(false)
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('leaves a row with no stored timing unknown instead of inventing a default', async () => {
    vi.mocked(api.get).mockResolvedValue([{ ...routine, daily_time_utc: '', timezone_name: '' }])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    expect(wrapper.text()).toContain('an unknown time')
    expect(wrapper.text()).not.toContain('06:00')
    expect(wrapper.text()).not.toContain('07:00')
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('')
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('')
    expect(state(wrapper)).toMatchObject({ dirty: false })
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).not.toHaveBeenCalled()
  })
})

describe('OnboardingCareStage safety', () => {
  it('shows a failed save inline, keeps Continue available, and clears the error on the next edit', async () => {
    vi.mocked(api.get).mockResolvedValue([routine])
    vi.mocked(api.patch).mockRejectedValueOnce(new Error('offline'))
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)
    await wrapper.get('input[type="time"]').setValue('09:15')
    expect(await save(wrapper)).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('offline')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true, error: 'offline' })
    // The stored schedule and the proposal both stay on screen.
    expect(wrapper.text()).toContain('Daily at 06:00 UTC')
    expect(wrapper.text()).toContain('Not saved yet')
    await wrapper.get('input[type="time"]').setValue('09:30')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('refuses to write a time without a timezone', async () => {
    vi.mocked(api.get).mockResolvedValue([routine])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)
    await wrapper.get('input[name="timezone"]').setValue('')

    expect(await save(wrapper)).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('Enter both a time and a timezone')
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('uses the availability answer to propose a slot until the time is edited', async () => {
    vi.mocked(api.get).mockResolvedValue([routine])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    await wrapper.findAll('input[name="availability"]')[1].setValue()
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('13:00')
    expect(wrapper.text()).toContain('Proposed schedule: daily at 13:00 UTC')
    expect(wrapper.text()).toContain('Daily at 06:00 UTC')
    expect(api.patch).not.toHaveBeenCalled()

    await wrapper.get('input[type="time"]').setValue('15:00')
    await wrapper.findAll('input[name="availability"]')[2].setValue()
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('15:00')
  })

  it('suggests the browser zone only when the stored row has none', async () => {
    vi.mocked(api.get).mockResolvedValue([{ ...routine, daily_time_utc: '', timezone_name: '' }])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('')

    await wrapper.findAll('input[name="availability"]')[0].setValue()
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe(browserZone)
  })
})
