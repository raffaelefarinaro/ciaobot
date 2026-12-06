// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import OnboardingCareStage from '../onboarding/OnboardingCareStage.vue'
import { api } from '../../lib/api'
import { useTaskStore } from '../../stores/tasks'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), patch: vi.fn() } }))

const context = { target: { kind: 'installation' as const }, workspace: 'personal', revision: 1, provisioned: true }
const routine = {
  schedule_id: 'system-memory-curation@personal', revision: 'care-1', title: 'Workspace care', prompt: 'unchanged prompt', frequency: 'weekly',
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
    expect(api.patch).toHaveBeenCalledWith('/api/schedules/system-memory-curation@personal', { time: '09:15', timezone: 'Europe/Paris', revision: 'care-1' })
    expect(api.patch).toHaveBeenCalledOnce()
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: false })
    expect(wrapper.text()).toContain('Daily at 09:15 Europe/Paris')
    expect(wrapper.text()).toContain('No change to the schedule on record')
    // Saving again with nothing new writes nothing more.
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenCalledOnce()
  })

  it('re-binds to the saved row revision on the next edit', async () => {
    vi.mocked(api.get).mockResolvedValue([routine])
    vi.mocked(api.patch)
      .mockResolvedValueOnce({ ...routine, revision: 'care-2', daily_time_utc: '09:15', timezone_name: 'UTC' } as never)
      .mockResolvedValueOnce({ ...routine, revision: 'care-3', daily_time_utc: '10:00', timezone_name: 'UTC' } as never)
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    await wrapper.get('input[type="time"]').setValue('09:15')
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenNthCalledWith(1, '/api/schedules/system-memory-curation@personal', {
      time: '09:15', timezone: 'UTC', revision: 'care-1',
    })

    // The next edit presents the revision the save returned, not the one the
    // screen started with.
    await wrapper.get('input[type="time"]').setValue('10:00')
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenNthCalledWith(2, '/api/schedules/system-memory-curation@personal', {
      time: '10:00', timezone: 'UTC', revision: 'care-2',
    })
    expect(wrapper.text()).toContain('Daily at 10:00 UTC')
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

  it('adopts the latest stored schedule on a conflict and retries only on the next explicit save', async () => {
    const initial = { ...routine, revision: 'care-1' }
    const latest = { ...routine, revision: 'care-2', daily_time_utc: '08:00', timezone_name: 'Europe/Zurich' }
    let reads = 0
    vi.mocked(api.get).mockImplementation(((url: string) => {
      if (url === '/api/schedules') {
        reads += 1
        return Promise.resolve([reads === 1 ? initial : latest]) as never
      }
      return Promise.reject(new Error(`unexpected ${url}`)) as never
    }) as typeof api.get)
    vi.mocked(api.patch)
      .mockRejectedValueOnce(Object.assign(new Error('schedule changed since you read it; reload and retry'), { status: 409 }))
      .mockResolvedValueOnce({ ...latest, revision: 'care-3', daily_time_utc: '09:00', timezone_name: 'UTC' } as never)
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    await wrapper.get('input[type="time"]').setValue('09:00')
    expect(await save(wrapper)).toBe(false)
    // The visible current schedule is the engine's latest; the draft is untouched.
    expect(wrapper.text()).toContain('Daily at 08:00 Europe/Zurich')
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('09:00')
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('UTC')
    expect(wrapper.text()).toContain('The schedule changed elsewhere')
    expect(wrapper.text()).toContain('your change is still here')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: true, canContinue: true })
    // No automatic retry, and no write against the stale revision.
    expect(api.patch).toHaveBeenCalledOnce()
    expect(api.patch).toHaveBeenNthCalledWith(1, '/api/schedules/system-memory-curation@personal', {
      time: '09:00', timezone: 'UTC', revision: 'care-1',
    })

    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenCalledTimes(2)
    expect(api.patch).toHaveBeenNthCalledWith(2, '/api/schedules/system-memory-curation@personal', {
      time: '09:00', timezone: 'UTC', revision: 'care-2',
    })
    expect(wrapper.text()).toContain('Daily at 09:00 UTC')
  })

  it('does not trust a changed cached row when the conflict re-read fails, and recovers on an explicit reload', async () => {
    const initial = { ...routine, revision: 'care-1' }
    const cached = { ...routine, revision: 'care-2', daily_time_utc: '08:00', timezone_name: 'Europe/Zurich' }
    const recovered = { ...routine, revision: 'care-3', daily_time_utc: '07:30', timezone_name: 'Europe/Paris' }
    let reads = 0
    vi.mocked(api.get).mockImplementation(((url: string) => {
      if (url === '/api/schedules') {
        reads += 1
        if (reads === 1) return Promise.resolve([initial]) as never
        if (reads <= 3) return Promise.reject(new Error('offline')) as never
        return Promise.resolve([recovered]) as never
      }
      return Promise.reject(new Error(`unexpected ${url}`)) as never
    }) as typeof api.get)
    vi.mocked(api.patch)
      .mockRejectedValueOnce(Object.assign(new Error('schedule changed since you read it; reload and retry'), { status: 409 }))
      .mockResolvedValueOnce({ ...recovered, revision: 'care-4', daily_time_utc: '09:15', timezone_name: 'UTC' } as never)
    const store = useTaskStore()
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    // Another surface changed the cached row, but the conflict re-read will fail.
    store.schedules = [cached] as never
    await wrapper.get('input[type="time"]').setValue('09:15')
    expect(await save(wrapper)).toBe(false)

    // The changed cache is not adopted as a verified schedule, and writes stop.
    expect(wrapper.text()).toContain('Unverified: the latest schedule could not be read')
    expect(wrapper.text()).toContain('Daily at 06:00 UTC')
    expect(wrapper.text()).not.toContain('Daily at 08:00 Europe/Zurich')
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('09:15')
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('UTC')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: true, canContinue: false })
    expect(api.patch).toHaveBeenCalledOnce()
    // Continue cannot write against an unverified schedule.
    expect(await save(wrapper)).toBe(false)
    expect(api.patch).toHaveBeenCalledOnce()

    // The explicit reload is a successful fresh read and restores writes.
    await wrapper.get('button.reload-schedule').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Unverified')
    expect(wrapper.text()).toContain('Daily at 07:30 Europe/Paris')
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('09:15')
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('UTC')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: true, canContinue: true })

    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenCalledTimes(2)
    expect(api.patch).toHaveBeenNthCalledWith(2, '/api/schedules/system-memory-curation@personal', {
      time: '09:15', timezone: 'UTC', revision: 'care-3',
    })
    expect(wrapper.text()).toContain('Daily at 09:15 UTC')
  })

  it('binds the save to the displayed revision when the shared cache changes', async () => {
    const displayed = { ...routine, revision: 'care-1' }
    const newer = { ...routine, revision: 'care-2', daily_time_utc: '08:00', timezone_name: 'Europe/Zurich' }
    let reads = 0
    vi.mocked(api.get).mockImplementation(((url: string) => {
      if (url === '/api/schedules') {
        reads += 1
        return Promise.resolve([reads === 1 ? displayed : newer]) as never
      }
      return Promise.reject(new Error(`unexpected ${url}`)) as never
    }) as typeof api.get)
    vi.mocked(api.patch)
      .mockRejectedValueOnce(Object.assign(new Error('schedule changed since you read it; reload and retry'), { status: 409 }))
      .mockResolvedValueOnce({ ...newer, revision: 'care-3', daily_time_utc: '09:15', timezone_name: 'UTC' } as never)
    const store = useTaskStore()
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    // The shared cache moves to a row this screen never displayed.
    store.schedules = [newer] as never
    await wrapper.get('input[type="time"]').setValue('09:15')
    expect(await save(wrapper)).toBe(false)

    // The write presents the displayed revision, so the engine conflicts instead
    // of silently overwriting the newer row with this screen's stale view.
    expect(api.patch).toHaveBeenNthCalledWith(1, '/api/schedules/system-memory-curation@personal', {
      time: '09:15', timezone: 'UTC', revision: 'care-1',
    })
    expect(wrapper.text()).toContain('Daily at 08:00 Europe/Zurich')
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('09:15')

    // Only the next explicit save writes, against the verified row it adopted.
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenNthCalledWith(2, '/api/schedules/system-memory-curation@personal', {
      time: '09:15', timezone: 'UTC', revision: 'care-2',
    })
  })

  it('keeps the draft and stays blocked when the explicit reload also fails', async () => {
    const initial = { ...routine, revision: 'care-1' }
    let reads = 0
    vi.mocked(api.get).mockImplementation(((url: string) => {
      if (url === '/api/schedules') {
        reads += 1
        if (reads === 1) return Promise.resolve([initial]) as never
        return Promise.reject(new Error('offline')) as never
      }
      return Promise.reject(new Error(`unexpected ${url}`)) as never
    }) as typeof api.get)
    vi.mocked(api.patch).mockRejectedValueOnce(Object.assign(new Error('schedule changed since you read it; reload and retry'), { status: 409 }))
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    await wrapper.get('input[type="time"]').setValue('09:15')
    expect(await save(wrapper)).toBe(false)
    expect(wrapper.text()).toContain('Unverified: the latest schedule could not be read')

    await wrapper.get('button.reload-schedule').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Could not read the current schedule. Reload it before saving.')
    expect(wrapper.text()).toContain('Unverified: the latest schedule could not be read')
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('09:15')
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('UTC')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: true, canContinue: false })
    expect(api.patch).toHaveBeenCalledOnce()
    expect(await save(wrapper)).toBe(false)
    expect(api.patch).toHaveBeenCalledOnce()
  })

  it('discloses the unsaved draft when the routine disappears on reload', async () => {
    const initial = { ...routine, revision: 'care-1' }
    let reads = 0
    vi.mocked(api.get).mockImplementation(((url: string) => {
      if (url === '/api/schedules') {
        reads += 1
        if (reads === 1) return Promise.resolve([initial]) as never
        if (reads <= 3) return Promise.reject(new Error('offline')) as never
        return Promise.resolve([]) as never
      }
      return Promise.reject(new Error(`unexpected ${url}`)) as never
    }) as typeof api.get)
    vi.mocked(api.patch).mockRejectedValueOnce(Object.assign(new Error('schedule changed since you read it; reload and retry'), { status: 409 }))
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    await wrapper.get('input[type="time"]').setValue('09:15')
    expect(await save(wrapper)).toBe(false)
    await wrapper.get('button.reload-schedule').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('This workspace no longer has a care schedule.')
    expect(wrapper.text()).toContain('Your unsaved time (09:15 UTC) was not saved.')
    expect(wrapper.find('input[type="time"]').exists()).toBe(false)
    expect(wrapper.find('button.reload-schedule').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Unverified')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenCalledOnce()
  })

  it('discloses the unsaved draft when the routine disappears on a successful conflict refresh', async () => {
    const initial = { ...routine, revision: 'care-1' }
    let reads = 0
    vi.mocked(api.get).mockImplementation(((url: string) => {
      if (url === '/api/schedules') {
        reads += 1
        return Promise.resolve(reads === 1 ? [initial] : []) as never
      }
      return Promise.reject(new Error(`unexpected ${url}`)) as never
    }) as typeof api.get)
    vi.mocked(api.patch).mockRejectedValueOnce(Object.assign(new Error('schedule changed since you read it; reload and retry'), { status: 409 }))
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    await wrapper.get('input[type="time"]').setValue('09:15')
    expect(await save(wrapper)).toBe(false)

    // The conflict re-read succeeded, but it found no routine. The draft is
    // disclosed rather than hidden behind the removed controls.
    expect(wrapper.text()).toContain('This workspace no longer has a care schedule.')
    expect(wrapper.text()).toContain('Your unsaved time (09:15 UTC) was not saved.')
    expect(wrapper.find('input[type="time"]').exists()).toBe(false)
    expect(wrapper.find('button.reload-schedule').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Unverified')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
    expect(api.patch).toHaveBeenCalledOnce()
    expect(await save(wrapper)).toBe(true)
    expect(api.patch).toHaveBeenCalledOnce()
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

  it('uses the availability answer to propose a local slot until the time is edited', async () => {
    vi.mocked(api.get).mockResolvedValue([routine])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)

    await wrapper.findAll('input[name="availability"]')[1].setValue()
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('13:00')
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe(browserZone)
    expect(wrapper.text()).toContain(`Proposed schedule: daily at 13:00 ${browserZone} (your browser timezone)`)
    expect(wrapper.text()).toContain('Daily at 06:00 UTC')
    expect(api.patch).not.toHaveBeenCalled()

    await wrapper.get('input[type="time"]').setValue('15:00')
    await wrapper.findAll('input[name="availability"]')[2].setValue()
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('15:00')
  })

  it('proposes the browser IANA zone, not the stored UTC wall clock', async () => {
    const resolved = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'America/New_York' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      vi.mocked(api.get).mockResolvedValue([routine])
      const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
      await loaded(wrapper)

      await wrapper.findAll('input[name="availability"]')[0].setValue()
      // 07:00 means a New York morning, not 07:00 in the stored UTC row.
      expect(wrapper.text()).toContain('Suggested times use your browser timezone, America/New_York')
      expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('07:00')
      expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('America/New_York')
      expect(wrapper.text()).toContain('Proposed schedule: daily at 07:00 America/New_York (your browser timezone)')
      // The schedule on record is still the stored UTC row.
      expect(wrapper.text()).toContain('Daily at 06:00 UTC')
      expect(api.patch).not.toHaveBeenCalled()
    } finally {
      resolved.mockRestore()
    }
  })

  it('proposes the browser IANA zone for a DST-observing zone, not a fixed offset', async () => {
    const resolved = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'Europe/Zurich' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      vi.mocked(api.get).mockResolvedValue([routine])
      const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
      await loaded(wrapper)

      await wrapper.findAll('input[name="availability"]')[2].setValue()
      // The wall clock stays 09:00 and the IANA zone carries the DST change.
      expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('09:00')
      expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('Europe/Zurich')
      expect(wrapper.text()).toContain('Proposed schedule: daily at 09:00 Europe/Zurich (your browser timezone)')
    } finally {
      resolved.mockRestore()
    }
  })

  it('suggests the browser zone when the stored row has none', async () => {
    vi.mocked(api.get).mockResolvedValue([{ ...routine, daily_time_utc: '', timezone_name: '' }])
    const wrapper = mount(OnboardingCareStage, { props: { context, busy: false } })
    await loaded(wrapper)
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe('')

    await wrapper.findAll('input[name="availability"]')[0].setValue()
    expect((wrapper.get('input[name="timezone"]').element as HTMLInputElement).value).toBe(browserZone)
  })
})
