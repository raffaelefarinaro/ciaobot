import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, screen, waitFor } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, ref } from 'vue'
import SettingsAppearance from '../components/settings/SettingsAppearance.vue'
import type { AppearancePayload } from '../lib/appearance'
import { activeFixtureBoundary, type FixtureRoute } from './fixtureBoundary'
import { appearanceFixturePayload, seedAppearance } from './appearanceFixture'
import { settingsScope } from './settingsScope'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** What the engine-shaped GET answers and what a successful PATCH replies with. */
type AppearanceFixture = {
  get: 'ok' | 'error'
  seeded: AppearancePayload
  /** What a successful PATCH (a choice) answers with. */
  patch?: AppearancePayload
  /** A failing PATCH instead. */
  patchError?: boolean
}

function payload(overrides: Partial<AppearancePayload>, revision = 'storybook-1'): AppearancePayload {
  return appearanceFixturePayload({ revision, ...overrides })
}

function appearanceRoutes(fixture: AppearanceFixture): FixtureRoute[] {
  return [
    {
      method: 'GET',
      path: '/api/settings/appearance',
      respond: () => fixture.get === 'error'
        ? json({ error: 'Synthetic appearance read failed' }, 500)
        : json(fixture.seeded),
    },
    {
      method: 'PATCH',
      path: '/api/settings/appearance',
      respond: () => fixture.patchError
        ? json({ error: 'Synthetic appearance refusal' }, 500)
        : json(fixture.patch ?? fixture.seeded),
    },
  ]
}

function renderAppearance(fixture: AppearanceFixture, narrow = false) {
  return defineComponent({
    setup() {
      const restore = seedAppearance(fixture.get === 'ok' ? fixture.seeded : {})
      const host = ref<HTMLElement>()
      const error = ref('')
      const boundary = activeFixtureBoundary()
      onBeforeUnmount(() => {
        try { restore() } finally { error.value = '' }
      })
      return () => h('div', narrow ? { style: 'max-width: 390px' } : {}, [
        h('p', { role: 'status' }, `Fixture requests: ${boundary?.requests.length ?? 0}. Violations: ${boundary?.violations.length ?? 0}.`),
        h('div', { ref: host }, [
          h(SettingsAppearance),
        ]),
        error.value ? h('p', { role: 'alert' }, error.value) : null,
        ...(boundary?.violations ?? []).map(message => h('p', { role: 'alert' }, message)),
      ])
    },
  })
}

const meta = {
  decorators: [settingsScope],
  id: 'settings-appearance',
  title: 'Settings appearance/SettingsAppearance',
  component: SettingsAppearance,
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof SettingsAppearance>
export default meta
type Story = StoryObj<typeof meta>

/** The boundary status line: the ledger must stay empty for every read and write. */
const fenceQuiet = async () => {
  await waitFor(() => expect(screen.getAllByText(/Fixture requests: 1/).length).toBeGreaterThan(0))
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(screen.getByText(/Violations: 0\./)).toBeTruthy()
  expect(screen.queryByText(/Story network violation/)).toBeNull()
}

export const Default: Story = {
  parameters: { fixture: { routes: appearanceRoutes({ get: 'ok', seeded: payload({}) }) } },
  render: () => renderAppearance({ get: 'ok', seeded: payload({}) }),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByRole('radiogroup', { name: 'Colour theme' })).toBeTruthy())
    expect(canvas.getByRole('radio', { name: 'Ciaobot' }).getAttribute('aria-checked')).toBe('true')
    expect(canvas.queryByRole('radiogroup', { name: 'Body font' })).toBeNull()
    expect(canvas.getByRole('button', { name: 'New theme…' })).toBeTruthy()
    expect(canvas.queryByRole('button', { name: 'Edit theme…' })).toBeNull()
    expect(canvas.queryByRole('alert')).toBeNull()
    await fenceQuiet()
  },
}

export const ColourTheme: Story = {
  parameters: { fixture: { routes: appearanceRoutes({ get: 'ok', seeded: payload({ color_theme: 'nord' }) }) } },
  render: () => renderAppearance({ get: 'ok', seeded: payload({ color_theme: 'nord' }) }),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByRole('radiogroup', { name: 'Colour theme' })).toBeTruthy())
    expect(canvas.getByRole('radio', { name: 'Nord' }).getAttribute('aria-checked')).toBe('true')
    expect(canvas.getByRole('radio', { name: 'Ciaobot' }).getAttribute('aria-checked')).toBe('false')
    expect(document.documentElement.dataset.colorTheme).toBe('nord')
    await fenceQuiet()
  },
}

const OWN_THEME = {
  color_theme: 'custom-night-shift',
  custom_themes: {
    'custom-night-shift': {
      label: 'Night shift',
      dark: { bg: '#000000', fg: '#f0f0f0', heading: '#00ff88', link: '#66ccff' },
      light: { bg: '#fdf6e3', fg: '#2b2b2b', heading: '#006644', link: '#005599' },
    },
  },
}

export const OwnTheme: Story = {
  parameters: { fixture: { routes: appearanceRoutes({ get: 'ok', seeded: payload(OWN_THEME) }) } },
  render: () => renderAppearance({ get: 'ok', seeded: payload(OWN_THEME) }),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByRole('radio', { name: 'Night shift' })).toBeTruthy())
    expect(canvas.getByRole('radio', { name: 'Night shift' }).getAttribute('aria-checked')).toBe('true')
    expect(canvas.getByRole('button', { name: 'New theme…' })).toBeTruthy()
    expect(canvas.getByRole('button', { name: 'Edit theme…' })).toBeTruthy()
    expect(document.documentElement.style.getPropertyValue('--ink-heading')).toBe('#00ff88')
    await fenceQuiet()
  },
}

/** What the retired global settings became: a pair for one side, no inks, the default pair for the other. */
const MIGRATED_THEME = {
  color_theme: 'custom-my-theme',
  custom_themes: {
    'custom-my-theme': {
      label: 'My theme',
      dark: { bg: '#101018', fg: '#e8e8f0' },
      light: { bg: '#f4f4fa', fg: '#1a1a2e' },
      font: 'serif' as const,
    },
  },
}

export const MigratedTheme: Story = {
  parameters: { fixture: { routes: appearanceRoutes({ get: 'ok', seeded: payload(MIGRATED_THEME) }) } },
  render: () => renderAppearance({ get: 'ok', seeded: payload(MIGRATED_THEME) }),
  play: async ({ canvas, userEvent }) => {
    await waitFor(() => expect(canvas.getByRole('radio', { name: 'My theme' })).toBeTruthy())
    expect(document.documentElement.style.getPropertyValue('--ink-link')).toBe('')
    expect(document.documentElement.dataset.bodyFont).toBe('serif')
    await fenceQuiet()
    await userEvent.click(canvas.getByRole('button', { name: 'Edit theme…' }))
    const dialog = await waitFor(() => screen.getByRole('dialog', { name: 'Edit theme' }))
    expect(dialog.querySelector<HTMLInputElement>('#theme-dark-link')!.placeholder).toBe('Automatic')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit theme' })).toBeNull())
  },
}

export const ChooseTheme: Story = {
  parameters: { fixture: { routes: appearanceRoutes({ get: 'ok', seeded: payload({}), patch: payload({ color_theme: 'nord' }, 'storybook-2') }) } },
  render: () => renderAppearance({ get: 'ok', seeded: payload({}), patch: payload({ color_theme: 'nord' }, 'storybook-2') }),
  play: async ({ canvas, userEvent }) => {
    await waitFor(() => expect(canvas.getByRole('radiogroup', { name: 'Colour theme' })).toBeTruthy())
    const nord = canvas.getByRole('radio', { name: 'Nord' })
    await userEvent.click(nord)
    expect(document.activeElement).toBe(nord)
    await waitFor(() => expect(nord.getAttribute('aria-checked')).toBe('true'))
    expect(canvas.queryByRole('alert')).toBeNull()
    await waitFor(() => expect(screen.getByText(/Fixture requests: 2/)).toBeTruthy())
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(screen.getByText(/Violations: 0\./)).toBeTruthy()
  },
}

export const SaveFailure: Story = {
  parameters: { fixture: { routes: appearanceRoutes({ get: 'ok', seeded: payload({}), patchError: true }) } },
  render: () => renderAppearance({ get: 'ok', seeded: payload({}), patchError: true }),
  play: async ({ canvas, userEvent }) => {
    await waitFor(() => expect(canvas.getByRole('radiogroup', { name: 'Colour theme' })).toBeTruthy())
    await userEvent.click(canvas.getByRole('radio', { name: 'Nord' }))
    const alert = await waitFor(() => screen.getByRole('alert'))
    expect(alert.textContent).toBe('Synthetic appearance refusal')
    // The rejected choice stays on the engine's value.
    expect(canvas.getByRole('radio', { name: 'Ciaobot' }).getAttribute('aria-checked')).toBe('true')
    expect(canvas.getByRole('radio', { name: 'Nord' }).getAttribute('aria-checked')).toBe('false')
    await waitFor(() => expect(screen.getByText(/Fixture requests: 2/)).toBeTruthy())
  },
}

export const LoadFailure: Story = {
  parameters: { fixture: { routes: appearanceRoutes({ get: 'error', seeded: payload({}) }) } },
  render: () => renderAppearance({ get: 'error', seeded: payload({}) }),
  play: async ({ canvas }) => {
    const alert = await waitFor(() => screen.getByRole('alert'))
    expect(alert.textContent).toBe('Could not load appearance settings.')
    // Before the first engine answer the groups show the shipped defaults.
    expect(canvas.getByRole('radio', { name: 'Ciaobot' }).getAttribute('aria-checked')).toBe('true')
    await fenceQuiet()
  },
}

export const Narrow: Story = {
  parameters: { fixture: { routes: appearanceRoutes({ get: 'ok', seeded: payload(OWN_THEME) }) } },
  render: () => renderAppearance({ get: 'ok', seeded: payload(OWN_THEME) }, true),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByRole('radiogroup', { name: 'Colour theme' })).toBeTruthy())
    expect(canvas.getByRole('button', { name: 'Edit theme…' })).toBeTruthy()
    expect((canvas.getByText(/Fixture requests:/).parentElement as HTMLElement).style.maxWidth).toBe('390px')
    await fenceQuiet()
  },
}
