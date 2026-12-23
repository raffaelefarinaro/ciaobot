import { defineComponent, h, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import OnboardingView from '../components/onboarding/OnboardingView.vue'
import type { OnboardingReceipt } from '../lib/onboarding'
import { mountConnected, type ConnectedFixture } from './mountConnected'
import { json, route, WORKSPACE } from './onboardingStagesFixture'

/**
 * The `/onboarding` route as a fresh installation reaches it straight after
 * first-run setup: the receipt's installation journey is in progress on the
 * location step and the installer already provisioned the folder and the
 * workspace, so Location shows both as set. Synthetic names and paths only.
 */
const receipt: OnboardingReceipt = {
  schema: 1,
  revision: 0,
  installation: { status: 'in_progress', step: 'location' },
  workspaces: {},
}

const baseRoutes = (body: OnboardingReceipt) => [
  route('GET', '/api/onboarding', () => json(body)),
  route('GET', '/api/workspaces', () => json({ workspaces: [{ name: WORKSPACE, default_provider: 'codex', provider_overrides: { codex: { model: 'storybook-codex' } } }] })),
  route('GET', '/api/setup-status', () => json({ bootstrap: false, ready: true, workspace_root: '/Users/storybook/Ciaobot', vault_root: '/Users/storybook/Notes' })),
]
const routes = baseRoutes(receipt)

/**
 * A folder adopted through the setup form already had Ciaobot data, so its
 * installation runs the short journey: AI and model, Access, Finish.
 */
const shortReceipt = (step: 'runtime' | 'finish'): OnboardingReceipt => ({
  schema: 1,
  revision: 1,
  installation: { status: 'in_progress', step, journey: 'short' },
  workspaces: {},
})
const providerRoutes = [
  route('GET', '/api/settings/providers', () => json({ connections: {
    claude: { ok: false, auth: 'not_installed', state: 'not_installed', command: 'storybook install claude', label: 'Claude Code' },
    codex: { ok: true, auth: 'signed in', state: 'ready', label: 'Codex' },
    opencode: { ok: false, auth: 'not signed in', state: 'failed', command: 'storybook login', label: 'opencode' },
  } })),
  route('GET', '/api/models?workspace=' + WORKSPACE, () => json({ provider_models: {}, provider_catalog_evidence: { codex: { status: 'observed', source: 'codex_initialize', models: [{ id: 'storybook-codex', label: 'Storybook Codex' }], reason: null } } })),
]
const finishRoutes = [
  route('GET', '/api/local/backup/setup-prompt', () => json({ context: { has_repo: true, has_commits: true, has_remote: false } })),
  route('GET', '/api/schedules', () => json([])),
  route('GET', '/api/settings/routines', () => json({ provider_default_modes: { codex: 'auto' } })),
]

const Inert = defineComponent({ render: () => h('p', 'Home (synthetic).') })

const Host = defineComponent({
  name: 'OnboardingViewStoryHost',
  setup() {
    const host = ref<HTMLElement>()
    const fixture = shallowRef<ConnectedFixture>()
    onMounted(() => {
      fixture.value = mountConnected(host.value!, {
        component: OnboardingView,
        entry: { path: '/onboarding', location: '/onboarding' },
        routerRoutes: [{ path: '/', component: Inert }],
      })
    })
    onBeforeUnmount(() => fixture.value?.dispose())
    return () => h('div', { ref: host })
  },
})

const meta = {
  id: 'onboarding-view',
  title: 'Onboarding runtime/OnboardingView',
  component: OnboardingView,
  tags: ['!autodocs'],
  parameters: { docs: { disable: true, story: { inline: false } }, controls: { disable: true } },
} satisfies Meta<typeof OnboardingView>
export default meta
type Story = StoryObj<typeof meta>

export const AfterSetup: Story = {
  parameters: { fixture: { routes } },
  render: () => h(Host),
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(canvasElement.querySelector('#onboarding-title')?.textContent).toBe('Your folder'))
    await waitFor(() => expect(canvasElement.textContent).toContain('/Users/storybook/Notes'))
    expect(canvasElement.textContent).toContain(WORKSPACE)
    expect(canvasElement.querySelector('.ob-button.leave')?.textContent).toBe('Leave setup')
  },
}

export const ShortJourney: Story = {
  parameters: { fixture: { routes: [...baseRoutes(shortReceipt('runtime')), ...providerRoutes] } },
  render: () => h(Host),
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(canvasElement.querySelector('#onboarding-title')?.textContent).toBe('Your assistant'))
    const steps = [...canvasElement.querySelectorAll('nav[aria-label="Setup steps"] li')].map(item => item.textContent ?? '')
    expect(steps).toHaveLength(3)
    expect(steps.join(' ')).not.toContain('Care')
    await waitFor(() => expect(canvasElement.textContent).toContain('Codex · storybook-codex'))
  },
}

export const ShortJourneyFinish: Story = {
  parameters: { fixture: { routes: [...baseRoutes(shortReceipt('finish')), ...providerRoutes, ...finishRoutes] } },
  render: () => h(Host),
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(canvasElement.querySelector('#onboarding-title')?.textContent).toBe('Finish'))
    expect(canvasElement.querySelector('#first-task')).toBeNull()
  },
}
