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

const routes = [
  route('GET', '/api/onboarding', () => json(receipt)),
  route('GET', '/api/workspaces', () => json({ workspaces: [{ name: WORKSPACE }] })),
  route('GET', '/api/setup-status', () => json({ bootstrap: false, ready: true, workspace_root: '/Users/storybook/Ciaobot' })),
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
    await waitFor(() => expect(canvasElement.textContent).toContain('/Users/storybook/Ciaobot'))
    expect(canvasElement.textContent).toContain(WORKSPACE)
    expect(canvasElement.querySelector('.ob-button.leave')?.textContent).toBe('Leave setup')
  },
}
