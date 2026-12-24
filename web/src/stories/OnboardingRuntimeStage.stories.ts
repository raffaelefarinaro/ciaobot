import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import OnboardingRuntimeStage from '../components/onboarding/OnboardingRuntimeStage.vue'
import { held, json, route, settled, stagePanel, WORKSPACE } from './onboardingStagesFixture'
const props = { context: { target: { kind: 'installation' as const }, workspace: WORKSPACE, revision: 1, provisioned: true }, busy: false }
const meta = { id: 'onboarding-runtime-stage', title: 'Onboarding runtime/Runtime', component: OnboardingRuntimeStage, args: props, tags: ['!autodocs'], parameters: { docs: { disable: true }, controls: { disable: true } } } satisfies Meta<typeof OnboardingRuntimeStage>
export default meta
type Story = StoryObj<typeof meta>
const render = () => stagePanel({ label: 'runtime', component: OnboardingRuntimeStage, props })
const ws = route('GET', '/api/workspaces', () => json({ workspaces: [{ name: WORKSPACE }] }))
const status = (connections: unknown) => route('GET', '/api/settings/providers', () => json({ connections }))
const models = (body: unknown) => route('GET', '/api/models?workspace=' + WORKSPACE, () => json(body))
const ready = { claude: { ok: true, auth: 'signed in', state: 'ready', label: 'Claude' } }
export const Loading: Story = { parameters: { fixture: { routes: [route('GET', '/api/settings/providers', held)] } }, render, play: async ({ canvasElement }) => { await settled(canvasElement); expect(canvasElement.textContent).toContain('Checking which AI tools') } }
export const StatusError: Story = { parameters: { fixture: { routes: [route('GET', '/api/settings/providers', () => json({}, 503)), ws] } }, render, play: async ({ canvasElement }) => { await settled(canvasElement); await waitFor(() => expect(canvasElement.textContent).toContain("Couldn't check the AI tools")) } }
export const EmptyProviders: Story = { parameters: { fixture: { routes: [status({}), ws] } }, render, play: async ({ canvasElement }) => { await settled(canvasElement); expect(canvasElement.textContent).toContain("couldn't check this tool") } }
export const SignIn: Story = { parameters: { fixture: { routes: [status({ claude: { ok: false, auth: 'signed out', command: 'storybook login', label: 'Claude' } }), ws] } }, render, play: async ({ canvasElement }) => { await settled(canvasElement); expect(canvasElement.textContent).toContain('storybook login') } }
export const LoadingModels: Story = { parameters: { fixture: { routes: [status(ready), ws, route('GET', '/api/models?workspace=' + WORKSPACE, held)] } }, render, play: async ({ canvasElement }) => { await settled(canvasElement); expect(canvasElement.textContent).toContain('Loading models') } }
export const EmptyModels: Story = { parameters: { fixture: { routes: [status(ready), ws, models({ provider_models: {} })] } }, render, play: async ({ canvasElement, userEvent }) => { await settled(canvasElement); expect(canvasElement.textContent).toContain("didn't list any models"); await userEvent.click([...canvasElement.querySelectorAll('button')].find(b => b.textContent?.includes('Decide later'))!); expect(canvasElement.textContent).toContain('No AI chosen yet') } }
export const ConfiguredModels: Story = { parameters: { fixture: { routes: [status(ready), ws, models({ provider_models: { claude: ['storybook-model'] } })] } }, render, play: async ({ canvasElement }) => { await settled(canvasElement); expect(canvasElement.textContent).toContain("Couldn't list models from this tool"); expect(canvasElement.textContent).toContain('storybook-model') } }
export const ModelError: Story = { parameters: { fixture: { routes: [status(ready), ws, route('GET', '/api/models?workspace=' + WORKSPACE, () => json({}, 503))] } }, render, play: async ({ canvasElement }) => { await settled(canvasElement); expect(canvasElement.textContent).toContain("Couldn't load the models") } }

const observed = { provider_models: { claude: ['storybook-alias'] }, provider_catalog_evidence: { claude: { status: 'observed', source: 'claude_initialize', models: [{ id: 'storybook-model', label: 'Storybook Model' }], reason: null } } }
const choiceRoutes = (reply: () => Response | Promise<never>) => [status(ready), ws, models(observed), route('PATCH', '/api/workspaces/' + WORKSPACE, reply)]
export const ReportedSaved: Story = { parameters: { fixture: { routes: choiceRoutes(() => json({})) } }, render, play: async ({ canvasElement, userEvent }) => { await settled(canvasElement); expect(canvasElement.textContent).not.toContain('storybook-alias'); await userEvent.click(canvasElement.querySelector<HTMLInputElement>('input[value=storybook-model]')!); await waitFor(() => expect(canvasElement.textContent).toContain('Fixture requests: 5.')); await waitFor(() => expect(canvasElement.textContent).toContain('"canContinue":true')) } }
export const ReportedSaving: Story = { parameters: { fixture: { routes: choiceRoutes(held) } }, render, play: async ({ canvasElement, userEvent }) => { await settled(canvasElement); await userEvent.click(canvasElement.querySelector<HTMLInputElement>('input[value=storybook-model]')!); await waitFor(() => expect(canvasElement.textContent).toContain('"pending":true')); expect(canvasElement.textContent).toContain('"canContinue":false') } }
export const SaveError: Story = { parameters: { fixture: { routes: choiceRoutes(() => json({ error: 'Synthetic refusal' }, 503)) } }, render, play: async ({ canvasElement, userEvent }) => { await settled(canvasElement); await userEvent.click(canvasElement.querySelector<HTMLInputElement>('input[value=storybook-model]')!); await waitFor(() => expect(canvasElement.querySelector('[role=alert]')?.textContent).toContain('Synthetic refusal')); expect(canvasElement.querySelector<HTMLInputElement>('input[value=storybook-model]')!.checked).toBe(true) } }
// Every registry runtime is offered with its own install and sign-in state;
// with no saved choice the stage starts on the one that is ready here.
const allRuntimes = {
  claude: { ok: false, auth: 'not_installed', state: 'not_installed', command: 'storybook install claude', label: 'Claude Code' },
  codex: { ok: true, auth: 'signed in', state: 'ready', label: 'Codex' },
  opencode: { ok: false, auth: 'not signed in', state: 'failed', command: 'storybook login', label: 'opencode' },
  agy: { ok: false, auth: 'logged_out', state: 'failed', command: 'agy acp --login', label: 'Antigravity' },
}
const codexObserved = { provider_models: {}, provider_catalog_evidence: { codex: { status: 'observed', source: 'codex_initialize', models: [{ id: 'storybook-codex', label: 'Storybook Codex' }], reason: null } } }
export const AllRuntimes: Story = { parameters: { fixture: { routes: [status(allRuntimes), ws, models(codexObserved)] } }, render, play: async ({ canvasElement }) => { await settled(canvasElement); const radios = [...canvasElement.querySelectorAll<HTMLInputElement>('input[name=runtime]')]; expect(radios.map(r => r.value)).toEqual(['claude', 'codex', 'opencode', 'agy']); await waitFor(() => expect(canvasElement.querySelector<HTMLInputElement>('input[value=codex]')!.checked).toBe(true)); const text = canvasElement.textContent ?? ''; expect(text).toContain('Not installed'); expect(text).toContain('Ready'); expect(text).toContain('Installed, can\'t connect'); await waitFor(() => expect(canvasElement.textContent).toContain('Storybook Codex')) } }
