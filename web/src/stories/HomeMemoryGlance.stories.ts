import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { RouteRecordRaw } from 'vue-router'
import HomeMemoryGlance from '../components/HomeMemoryGlance.vue'
import DockedWindow from '../components/DockedWindow.vue'
import { useProjectStore } from '../stores/projects'
import { mountConnected } from './mountConnected'
import { assertFenceQuiet } from './homeWindowsFixture'
import { glanceRoutes, glanceWorkspaces, type GlanceState } from './homeMemoryGlanceFixture'

function destination(path: string): RouteRecordRaw {
  return { path, component: defineComponent({ render: () => h('p', `Inert ${path} destination — no page or bootstrap mounted.`) }) }
}

function mountGlance(host: HTMLElement) {
  const GlanceWindow = defineComponent({
    render: () => h(DockedWindow, { title: 'At a glance', id: 'story-glance-title' }, () => h(HomeMemoryGlance)),
  })
  return mountConnected(host, {
    component: GlanceWindow,
    routerRoutes: [destination('/memory/skills'), destination('/memory/changes')],
    seed: pinia => { useProjectStore(pinia).activeWorkspace = 'storybook-alpha' },
  })
}

function renderState(state: GlanceState) {
  return defineComponent({
    setup() {
      const host = ref<HTMLElement>()
      const fixture = shallowRef<ReturnType<typeof mountGlance>>()
      const error = ref('')
      onMounted(() => {
        try { fixture.value = mountGlance(host.value!) }
        catch (cause) { error.value = String(cause) }
      })
      onBeforeUnmount(() => fixture.value?.dispose())
      return () => h('div', { style: 'max-width: 320px' }, [
        h('p', `Synthetic ${state} fixture for Home's Memory rows.`),
        h('label', [
          'Fixture workspace ',
          h('select', {
            'aria-label': 'Fixture workspace',
            onChange: (event: Event) => {
              if (fixture.value) useProjectStore(fixture.value.pinia).activeWorkspace = (event.target as HTMLSelectElement).value
            },
          }, glanceWorkspaces.map(value => h('option', { value }, value))),
        ]),
        h('div', { ref: host }),
        h('p', { role: 'status', 'aria-label': 'Fixture ledger' },
          `Fixture requests: ${fixture.value?.boundary.requests.length ?? 0}. Violations: ${fixture.value?.boundary.violations.length ?? 0}.`),
        error.value ? h('p', { role: 'alert' }, error.value) : null,
        ...(fixture.value?.boundary.violations ?? []).map(message => h('p', { role: 'alert' }, message)),
      ])
    },
  })
}

const meta = {
  id: 'connected-home-memory-glance',
  title: 'Connected/Home memory glance',
  component: HomeMemoryGlance,
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof HomeMemoryGlance>
export default meta
type Story = StoryObj<typeof meta>

export const Waiting: Story = {
  parameters: { fixture: { routes: glanceRoutes('waiting') } },
  render: () => renderState('waiting'),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas, 2)
    expect(canvas.getByRole('link', { name: /Skill suggestions/ }).textContent).toContain('2 skill suggestions waiting for a decision.')
    expect(canvas.getByRole('link', { name: /Changes/ }).textContent).toContain('Nov 27 · 2 lines changed · 1 skill suggestion.')
  },
}

export const Clear: Story = {
  parameters: { fixture: { routes: glanceRoutes('clear') } },
  render: () => renderState('clear'),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas, 2)
    expect(canvas.getByRole('link', { name: /Skill suggestions/ }).textContent).toContain('No skill suggestions waiting.')
    expect(canvas.getByRole('link', { name: /Changes/ }).textContent).toContain('Nov 27 · No changes found in the records read.')
  },
}

export const Checking: Story = {
  parameters: { fixture: { routes: glanceRoutes('loading') } },
  render: () => renderState('loading'),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas, 2)
    expect(canvas.getByRole('link', { name: /Skill suggestions/ }).textContent).toContain('Checking suggestions.')
    expect(canvas.getByRole('link', { name: /Changes/ }).textContent).toContain('Checking recent changes.')
  },
}

export const Failed: Story = {
  parameters: { fixture: { routes: glanceRoutes('failed') } },
  render: () => renderState('failed'),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas, 2)
    expect(canvas.getByRole('link', { name: /Skill suggestions/ }).textContent).toContain('Could not read the suggestions.')
    expect(canvas.getByRole('link', { name: /Changes/ }).textContent).toContain('Could not read recent changes.')
  },
}

export const Partial: Story = {
  parameters: { fixture: { routes: glanceRoutes('partial') } },
  render: () => renderState('partial'),
  play: async ({ canvas }) => {
    await assertFenceQuiet(canvas, 2)
    expect(canvas.getByRole('link', { name: /Skill suggestions/ }).textContent)
      .toContain('No waiting suggestions in the files read; 2 proposal files could not be read and the list is truncated.')
    expect(canvas.getByRole('link', { name: /Changes/ }).textContent).toContain('Nov 27 · Could not read the undo log.')
    expect(canvas.getByRole('link', { name: /Skill suggestions/ }).textContent).not.toContain('No skill suggestions waiting.')
    expect(canvas.getByRole('link', { name: /Changes/ }).textContent).not.toContain('No changes found in the records read.')
  },
}
