import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import OnboardingCareStage from '../components/onboarding/OnboardingCareStage.vue'
import type { OnboardingStageProps } from '../lib/onboarding'
import { careRoutine, held, json, route, settled, stagePanel, WORKSPACE } from './onboardingStagesFixture'

/**
 * OnboardingCareStage (the `components-onboarding-onboarding-care-stage`
 * inventory row, #3309): the Workspace care routine explanation and timing.
 * The stage reads /api/schedules on mount, shows the row the engine has, and
 * writes only a time the person changed for the shell's Continue through
 * `store.updateSchedule`; both run inside the #3267 boundary. The exposed
 * `save` is driven by the host's `Call stage save` control, which is the seam
 * the shell binds, not an actor inside the stage. Synthetic routine only.
 */
const meta = {
  id: 'onboarding-care-stage',
  title: 'Onboarding stable stages/OnboardingCareStage',
  component: OnboardingCareStage,
  // The meta args exist for the CSF type only: each story's render mounts the
  // production stage with its own synthetic context.
  args: {
    context: { target: { kind: 'installation' }, workspace: WORKSPACE, revision: 2, provisioned: true },
    busy: false,
  },
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof OnboardingCareStage>
export default meta
type Story = StoryObj<typeof meta>

const props = (): OnboardingStageProps => ({
  context: { target: { kind: 'installation' }, workspace: WORKSPACE, revision: 2, provisioned: true },
  busy: false,
})

const schedules = (respond: () => Response | Promise<never>) => route('GET', '/api/schedules', respond)
const patchRoutine = (respond: () => Response | Promise<never>) =>
  route('PATCH', `/api/schedules/system-memory-curation@${WORKSPACE}`, respond)

const NO_ROUTINE = 'No Workspace care routine is installed for this workspace, so there is no schedule to change. Nothing was created.'
const NO_CHANGE = 'No change to the schedule on record. Continue keeps it as it is.'
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export const Loading: Story = {
  // The held schedule read: the stage says it is reading, not that no routine
  // exists. No controls are drawn before the answer arrives.
  parameters: { fixture: { routes: [schedules(held)] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props() }),
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Reading the care schedule'))
    expect(canvasElement.textContent).not.toContain('No Workspace care routine is installed')
    expect(canvasElement.querySelector('[role="radiogroup"]')).toBeNull()
    expect(canvasElement.querySelectorAll('[role="alert"]')).toHaveLength(0)
    expect(canvasElement.textContent).toContain('StageState: {"dirty":false,"pending":false,"canContinue":true,"error":null}.')
  },
}

export const NoRoutine: Story = {
  // A loaded list without the system-memory-curation routine: the stage says
  // nothing was created, draws no controls, and Continue passes.
  parameters: { fixture: { routes: [schedules(() => json([]))] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props() }),
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain(NO_ROUTINE))
    expect(canvasElement.querySelector('[role="radiogroup"]')).toBeNull()
    const status = [...canvasElement.querySelectorAll('[role="status"]')].find((el) => el.textContent?.includes('No Workspace care routine is installed'))
    expect(status).toBeTruthy()
    expect(canvasElement.textContent).toContain('StageState: {"dirty":false,"pending":false,"canContinue":true,"error":null}.')
    expect(canvasElement.textContent).toContain('Fixture requests: 1.')
  },
}

export const LoadFailure: Story = {
  // A failed schedule read: the alert reports the engine's message, and the
  // stage claims neither a missing routine nor a default time.
  parameters: { fixture: { routes: [schedules(() => json({ error: 'Synthetic refusal' }, 503))] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props() }),
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.querySelector('[role="alert"]')?.textContent).toBe('Synthetic refusal'))
    expect(canvasElement.textContent).not.toContain('No Workspace care routine is installed')
    expect(canvasElement.textContent).not.toContain('07:00')
    expect(canvasElement.querySelector('[role="radiogroup"]')).toBeNull()
    // Continue is never a dead end in the owner: the error rides the emitted
    // state while canContinue stays bound to a pending save only.
    expect(canvasElement.textContent).toContain('StageState: {"dirty":false,"pending":false,"canContinue":true,"error":"Synthetic refusal"}.')
  },
}

// The read counter the refresh story's route answers from. The render resets it,
// so each mount starts with the first (loaded) read.
let careReads = 0

export const RefreshFailure: Story = {
  // The exposed refresh re-runs the read: a refused re-read keeps the stored
  // schedule and the untouched draft on screen and reports the engine's message.
  parameters: {
    fixture: {
      routes: [
        schedules(() => (++careReads === 1 ? json([careRoutine()]) : json({ error: 'Synthetic refusal' }, 503))),
      ],
    },
  },
  render: () => {
    careReads = 0
    return stagePanel({ label: 'care', component: OnboardingCareStage, props: props(), exposed: ['refresh'] })
  },
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Daily at 06:00 UTC'))
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.stage-host-button')!)
    await waitFor(() => expect(canvasElement.querySelector('[role="alert"]')?.textContent).toBe('Synthetic refusal'))
    expect(canvasElement.textContent).toContain('Current schedule')
    expect(canvasElement.textContent).toContain('Daily at 06:00 UTC')
    expect(canvasElement.textContent).toContain('Fixture requests: 2.')
    // The stored schedule is unchanged, so the draft is not dirty.
    expect(canvasElement.textContent).toContain('StageState: {"dirty":false,"pending":false,"canContinue":true,"error":"Synthetic refusal"}.')
    expect(canvasElement.textContent).toMatch(/Violations: 0\./)
  },
}

export const Default: Story = {
  // A routine installed and enabled: the explanation, the schedule on record,
  // the optional availability suggestion and the timing fields.
  parameters: { fixture: { routes: [schedules(() => json([careRoutine()]))] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props() }),
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Daily at 06:00 UTC'))
    expect(canvasElement.textContent).toContain('Workspace care is a daily tidy-up')
    expect(canvasElement.textContent).toContain('Current schedule')
    const group = canvasElement.querySelector<HTMLElement>('[role="radiogroup"]')!
    expect(group.getAttribute('data-layout')).toBe('segmented')
    const availability = [...canvasElement.querySelectorAll<HTMLInputElement>('input[name="availability"]')]
    expect(availability.map((input) => input.value)).toEqual(['always on', 'daytime', 'varies'])
    // No answer about this computer is selected for the person.
    expect(availability.some((input) => input.checked)).toBe(false)
    const time = canvasElement.querySelector<HTMLInputElement>('input[type="time"]')!
    expect(time.value).toBe('06:00')
    const zone = canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')!
    expect(zone.value).toBe('UTC')
    // The fields are the schedule on record, not a proposal to replace it.
    expect(canvasElement.textContent).toContain(NO_CHANGE)
    expect(canvasElement.textContent).toContain('StageState: {"dirty":false,"pending":false,"canContinue":true,"error":null}.')
  },
}

export const UnknownStoredTime: Story = {
  // A row with no stored time or zone: the stage says the time is unknown and
  // leaves the fields empty rather than inventing the packaged default.
  parameters: { fixture: { routes: [schedules(() => json([careRoutine({ daily_time_utc: '', timezone_name: '' })]))] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props() }),
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('an unknown time'))
    expect(canvasElement.textContent).not.toContain('06:00')
    expect(canvasElement.textContent).not.toContain('07:00')
    expect(canvasElement.querySelector<HTMLInputElement>('input[type="time"]')!.value).toBe('')
    expect(canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')!.value).toBe('')
    expect(canvasElement.textContent).toContain('StageState: {"dirty":false,"pending":false,"canContinue":true,"error":null}.')
  },
}

export const Paused: Story = {
  // routine.enabled false: the current schedule reads paused, with the stored
  // time kept and the controls still editable.
  parameters: { fixture: { routes: [schedules(() => json([careRoutine({ enabled: false })]))] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props() }),
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Paused. It is set for 06:00 UTC; nothing runs until you turn it on in Automations.'))
    expect(canvasElement.querySelector('[role="radiogroup"]')).toBeTruthy()
    expect(canvasElement.textContent).toContain(NO_CHANGE)
  },
}

export const AvailabilityEdit: Story = {
  // Choosing an availability proposes its local slot in the browser's IANA
  // zone; the stored schedule is still shown above it, and nothing is written.
  parameters: { fixture: { routes: [schedules(() => json([careRoutine()]))] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props() }),
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    const varies = canvasElement.querySelector<HTMLInputElement>('input[value="varies"]')!
    await userEvent.click(varies)
    await waitFor(() => expect(varies.checked).toBe(true))
    // The checked segment marks the answer and the slot follows the suggestion.
    expect(canvasElement.querySelector('.ob-choice[data-checked="true"]')!.querySelector('input')!.value).toBe('varies')
    await waitFor(() => expect(canvasElement.querySelector<HTMLInputElement>('input[type="time"]')!.value).toBe('09:00'))
    expect(canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')!.value).toBe(browserZone)
    await waitFor(() => expect(canvasElement.textContent).toContain(`Proposed schedule: daily at 09:00 ${browserZone} (your browser timezone)`))
    expect(canvasElement.textContent).toContain('Not saved yet')
    // The schedule on record is unchanged and still visible.
    expect(canvasElement.textContent).toContain('Current schedule')
    expect(canvasElement.textContent).toContain('Daily at 06:00 UTC')
    expect(canvasElement.textContent).toContain('StageState: {"dirty":true,"pending":false,"canContinue":true,"error":null}.')
  },
}

export const TimezoneEdit: Story = {
  // Typing into the timezone marks the proposal edited for the shell's Continue.
  parameters: { fixture: { routes: [schedules(() => json([careRoutine()]))] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props() }),
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    const zone = await waitFor(() => {
      const found = canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')
      expect(found).toBeTruthy()
      return found!
    })
    // Replace the stored zone: typing appends, so the timezone is cleared first.
    await userEvent.clear(zone)
    await userEvent.type(zone, 'Europe/Paris')
    await waitFor(() => expect(canvasElement.textContent).toContain('Proposed schedule: daily at 06:00 Europe/Paris'))
    expect(zone.value).toBe('Europe/Paris')
    expect(canvasElement.textContent).toContain('StageState: {"dirty":true,"pending":false,"canContinue":true,"error":null}.')
  },
}

export const SaveApplied: Story = {
  // The shell's Continue drives the exposed save: the PATCH writes the edit and
  // the current schedule becomes the saved one.
  parameters: {
    fixture: {
      routes: [
        schedules(() => json([careRoutine()])),
        patchRoutine(() => json(careRoutine({ daily_time_utc: '09:00', timezone_name: browserZone }))),
      ],
    },
  },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props(), exposed: ['save'] }),
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    const varies = canvasElement.querySelector<HTMLInputElement>('input[value="varies"]')!
    await userEvent.click(varies)
    await waitFor(() => expect(canvasElement.textContent).toContain('Not saved yet'))
    const save = canvasElement.querySelector<HTMLButtonElement>('button.stage-host-button')!
    expect(save.textContent?.trim()).toBe('Call stage save')
    await userEvent.click(save)
    // The write answers: the proposal is stored and the schedule on record moves.
    await waitFor(() => expect(canvasElement.textContent).toContain(`Daily at 09:00 ${browserZone}`))
    expect(canvasElement.textContent).toContain(NO_CHANGE)
    expect(canvasElement.textContent).toContain('Fixture requests: 2.')
    expect(canvasElement.textContent).toContain('StageState: {"dirty":false,"pending":false,"canContinue":true,"error":null}.')
    expect(canvasElement.textContent).toMatch(/Violations: 0\./)
  },
}

export const SaveRefused: Story = {
  // A refused PATCH through the exposed save: the alert shows the engine's
  // message, the stored schedule stays visible and the proposal stays edited.
  parameters: {
    fixture: {
      routes: [
        schedules(() => json([careRoutine()])),
        patchRoutine(() => json({ error: 'Synthetic refusal' }, 503)),
      ],
    },
  },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props(), exposed: ['save'] }),
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    await userEvent.click(canvasElement.querySelector<HTMLInputElement>('input[value="varies"]')!)
    await waitFor(() => expect(canvasElement.textContent).toContain('Not saved yet'))
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.stage-host-button')!)
    await waitFor(() => expect(canvasElement.querySelector('[role="alert"]')?.textContent).toBe('Synthetic refusal'))
    expect(canvasElement.textContent).toContain('Current schedule')
    expect(canvasElement.textContent).toContain('Daily at 06:00 UTC')
    expect(canvasElement.textContent).toContain('Not saved yet')
    expect(canvasElement.textContent).toContain('Fixture requests: 2.')
    expect(canvasElement.textContent).toContain('StageState: {"dirty":true,"pending":false,"canContinue":true,"error":"Synthetic refusal"}.')
    expect(canvasElement.textContent).toMatch(/Violations: 0\./)
  },
}

// The read counter the conflict story's route answers from. The render resets
// it, so each mount starts with the first (stored) read and the conflict re-read
// gets the newer row.
let conflictReads = 0

export const Conflict: Story = {
  // A 409 on save: the current schedule refreshes to the engine's row and the
  // unsaved draft stays. No second write happens until the person continues
  // again, so the stale revision is never resubmitted silently.
  parameters: {
    fixture: {
      routes: [
        schedules(() => json([
          ++conflictReads === 1
            ? careRoutine({ revision: 'sb-care-1' })
            : careRoutine({ revision: 'sb-care-2', daily_time_utc: '08:00', timezone_name: 'Europe/Zurich' }),
        ])),
        patchRoutine(() => json({ error: 'schedule changed since you read it; reload and retry', code: 'schedule_conflict' }, 409)),
      ],
    },
  },
  render: () => {
    conflictReads = 0
    return stagePanel({ label: 'care', component: OnboardingCareStage, props: props(), exposed: ['save'] })
  },
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Daily at 06:00 UTC'))
    await userEvent.click(canvasElement.querySelector<HTMLInputElement>('input[value="varies"]')!)
    await waitFor(() => expect(canvasElement.textContent).toContain('Not saved yet'))
    const draftZone = canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')!.value
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.stage-host-button')!)
    await waitFor(() => expect(canvasElement.textContent).toContain('Daily at 08:00 Europe/Zurich'))
    expect(canvasElement.querySelector('[role="alert"]')?.textContent).toContain('The schedule changed elsewhere')
    // The draft survives the refresh untouched.
    expect(canvasElement.querySelector<HTMLInputElement>('input[type="time"]')!.value).toBe('09:00')
    expect(canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')!.value).toBe(draftZone)
    // GET, the refused PATCH, and the one conflict re-read: no automatic retry.
    expect(canvasElement.textContent).toContain('Fixture requests: 3.')
    const stateLine = [...canvasElement.querySelectorAll('[role="status"]')]
      .map((el) => el.textContent ?? '')
      .find((text) => text.startsWith('StageState:'))!
    expect(stateLine).toContain('"dirty":true')
    expect(stateLine).toContain('The schedule changed elsewhere')
    expect(canvasElement.textContent).toMatch(/Violations: 0\./)
  },
}

let unverifiedOnlyReads = 0
let unverifiedOnlyWrites = 0

export const ConflictUnverified: Story = {
  // A 409 whose conflict re-read fails marks the schedule unverified and blocks
  // writes. The last verified row and the draft stay visible; only the explicit
  // Reload schedule control can move the stage forward.
  parameters: {
    fixture: {
      routes: [
        schedules(() => {
          unverifiedOnlyReads += 1
          if (unverifiedOnlyReads === 1) return json([careRoutine({ revision: 'sb-care-1' })])
          return json({ error: 'Synthetic read failure' }, 503)
        }),
        patchRoutine(() => {
          unverifiedOnlyWrites += 1
          return json({ error: 'schedule changed since you read it; reload and retry', code: 'schedule_conflict' }, 409)
        }),
      ],
    },
  },
  render: () => {
    unverifiedOnlyReads = 0
    unverifiedOnlyWrites = 0
    return stagePanel({ label: 'care', component: OnboardingCareStage, props: props(), exposed: ['save'] })
  },
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Daily at 06:00 UTC'))
    await userEvent.click(canvasElement.querySelector<HTMLInputElement>('input[value="varies"]')!)
    await waitFor(() => expect(canvasElement.textContent).toContain('Not saved yet'))
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.stage-host-button')!)

    await waitFor(() => expect(canvasElement.textContent).toContain('Unverified: the latest schedule could not be read'))
    expect(canvasElement.textContent).toContain('Daily at 06:00 UTC (on)')
    expect(canvasElement.querySelector<HTMLInputElement>('input[type="time"]')!.value).toBe('09:00')
    expect(canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')!.value).toBe(browserZone)
    expect(canvasElement.querySelector<HTMLButtonElement>('button.reload-schedule')).toBeTruthy()
    const blockedState = [...canvasElement.querySelectorAll('[role="status"]')]
      .map((el) => el.textContent ?? '')
      .find((text) => text.startsWith('StageState:'))!
    expect(blockedState).toContain('"dirty":true')
    expect(blockedState).toContain('"canContinue":false')
    expect(canvasElement.textContent).toContain('Fixture requests: 3.')
    expect(canvasElement.textContent).toMatch(/Violations: 0\./)
  },
}

// The read and write counters the recovery story answers from. The render resets
// them, so each mount starts with the stored read, a refused first write, and a
// failed conflict read, then one successful explicit reload.
let unverifiedReads = 0
let unverifiedWrites = 0

export const ConflictRecovery: Story = {
  // The same failed conflict read, then the explicit Reload schedule adopts a
  // fresh row and re-enables saving; the draft survives both steps.
  parameters: {
    fixture: {
      routes: [
        schedules(() => {
          unverifiedReads += 1
          if (unverifiedReads === 1) return json([careRoutine({ revision: 'sb-care-1' })])
          if (unverifiedReads === 2) return json({ error: 'Synthetic read failure' }, 503)
          return json([careRoutine({ revision: 'sb-care-3', daily_time_utc: '07:30', timezone_name: 'Europe/Paris' })])
        }),
        patchRoutine(() => {
          unverifiedWrites += 1
          if (unverifiedWrites === 1) {
            return json({ error: 'schedule changed since you read it; reload and retry', code: 'schedule_conflict' }, 409)
          }
          return json(careRoutine({ revision: 'sb-care-4', daily_time_utc: '09:00', timezone_name: browserZone }))
        }),
      ],
    },
  },
  render: () => {
    unverifiedReads = 0
    unverifiedWrites = 0
    return stagePanel({ label: 'care', component: OnboardingCareStage, props: props(), exposed: ['save'] })
  },
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Daily at 06:00 UTC'))
    await userEvent.click(canvasElement.querySelector<HTMLInputElement>('input[value="varies"]')!)
    await waitFor(() => expect(canvasElement.textContent).toContain('Not saved yet'))
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.stage-host-button')!)

    // The failed conflict read is visible, the last verified row stays, and
    // Continue is blocked until a fresh read succeeds.
    await waitFor(() => expect(canvasElement.textContent).toContain('Unverified: the latest schedule could not be read'))
    expect(canvasElement.textContent).toContain('Daily at 06:00 UTC (on)')
    expect(canvasElement.querySelector<HTMLInputElement>('input[type="time"]')!.value).toBe('09:00')
    expect(canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')!.value).toBe(browserZone)
    expect(canvasElement.querySelector<HTMLButtonElement>('button.reload-schedule')).toBeTruthy()
    const blockedState = [...canvasElement.querySelectorAll('[role="status"]')]
      .map((el) => el.textContent ?? '')
      .find((text) => text.startsWith('StageState:'))!
    expect(blockedState).toContain('"dirty":true')
    expect(blockedState).toContain('"canContinue":false')
    expect(canvasElement.textContent).toContain('Fixture requests: 3.')

    // The explicit reload succeeds, adopts the latest row and re-enables saving.
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.reload-schedule')!)
    await waitFor(() => expect(canvasElement.textContent).toContain('Daily at 07:30 Europe/Paris'))
    expect(canvasElement.textContent).not.toContain('Unverified')
    expect(canvasElement.querySelector<HTMLInputElement>('input[type="time"]')!.value).toBe('09:00')
    expect(canvasElement.querySelector<HTMLInputElement>('input[name="timezone"]')!.value).toBe(browserZone)
    const readyState = [...canvasElement.querySelectorAll('[role="status"]')]
      .map((el) => el.textContent ?? '')
      .find((text) => text.startsWith('StageState:'))!
    expect(readyState).toContain('"canContinue":true')
    expect(canvasElement.textContent).toContain('Fixture requests: 4.')

    // Only the next explicit save writes, against the refreshed revision.
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.stage-host-button')!)
    await waitFor(() => expect(canvasElement.textContent).toContain(`Daily at 09:00 ${browserZone}`))
    expect(canvasElement.textContent).toContain('Fixture requests: 5.')
    expect(canvasElement.textContent).toContain('StageState: {"dirty":false,"pending":false,"canContinue":true,"error":null}.')
    expect(canvasElement.textContent).toMatch(/Violations: 0\./)
  },
}

let disappearedReads = 0
let disappearedWrites = 0

export const RoutineDisappeared: Story = {
  // The explicit reload succeeds but the routine is gone. The controls disappear
  // and the stage discloses the unsaved draft and its value instead of hiding it.
  parameters: {
    fixture: {
      routes: [
        schedules(() => {
          disappearedReads += 1
          if (disappearedReads === 1) return json([careRoutine({ revision: 'sb-care-1' })])
          if (disappearedReads === 2) return json({ error: 'Synthetic read failure' }, 503)
          return json([])
        }),
        patchRoutine(() => {
          disappearedWrites += 1
          return json({ error: 'schedule changed since you read it; reload and retry', code: 'schedule_conflict' }, 409)
        }),
      ],
    },
  },
  render: () => {
    disappearedReads = 0
    disappearedWrites = 0
    return stagePanel({ label: 'care', component: OnboardingCareStage, props: props(), exposed: ['save'] })
  },
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Daily at 06:00 UTC'))
    await userEvent.click(canvasElement.querySelector<HTMLInputElement>('input[value="varies"]')!)
    await waitFor(() => expect(canvasElement.textContent).toContain('Not saved yet'))
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.stage-host-button')!)
    await waitFor(() => expect(canvasElement.textContent).toContain('Unverified: the latest schedule could not be read'))
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('button.reload-schedule')!)

    await waitFor(() => expect(canvasElement.textContent).toContain('This workspace no longer has a care schedule.'))
    expect(canvasElement.textContent).toContain(`Your unsaved time (09:00 ${browserZone}) was not saved.`)
    expect(canvasElement.querySelector('input[type="time"]')).toBeNull()
    expect(canvasElement.querySelector('button.reload-schedule')).toBeNull()
    expect(canvasElement.textContent).not.toContain('Unverified')
    const goneState = [...canvasElement.querySelectorAll('[role="status"]')]
      .map((el) => el.textContent ?? '')
      .find((text) => text.startsWith('StageState:'))!
    expect(goneState).toContain('"dirty":false')
    expect(goneState).toContain('"canContinue":true')
    expect(canvasElement.textContent).toContain('Fixture requests: 4.')
    expect(canvasElement.textContent).toMatch(/Violations: 0\./)
  },
}

export const Narrow: Story = {
  // At 390px the time and timezone fields stack: the explanation, schedule and
  // proposal stay one column.
  parameters: { fixture: { routes: [schedules(() => json([careRoutine()]))] } },
  render: () => stagePanel({ label: 'care', component: OnboardingCareStage, props: props(), narrow: true }),
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    const stage = await waitFor(() => {
      const found = canvasElement.querySelector<HTMLElement>('.care-stage')
      expect(found).toBeTruthy()
      return found!
    })
    expect(stage.getBoundingClientRect().width).toBeLessThanOrEqual(391)
    expect(canvasElement.querySelector('[role="radiogroup"]')).toBeTruthy()
    expect(canvasElement.textContent).toContain('Daily at 06:00 UTC')
    const time = canvasElement.querySelector<HTMLInputElement>('.care-stage .fields input[type="time"]')!
    const zone = canvasElement.querySelector<HTMLInputElement>('.care-stage .fields input[name="timezone"]')!
    expect(zone.getBoundingClientRect().top - time.getBoundingClientRect().top).toBeGreaterThan(0)
    expect(canvasElement.textContent).toMatch(/Violations: 0\./)
  },
}
