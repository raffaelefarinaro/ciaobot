import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import MemoryMapView from '../components/MemoryMapView.vue'
import { mapNoteIds, mapRoutes, mountMapFixture } from './memoryMapFixture'

/**
 * The MemoryMapView composition over the fail-closed fixture boundary. Every
 * story mounts the production component (whose own imports own its children)
 * with the synthetic storybook vault. The Unsure section reads its list from
 * the declared `/api/memory/unsure` route (thirteen synthetic lines).
 */

/** Which seeded note the tile shows; the tile reads the note's own file. */
function selectedIdFor(state: MapState): string | undefined {
  switch (state) {
    case 'detail-stale': return mapNoteIds.project
    case 'detail-facts': return mapNoteIds.facts
    default: return undefined
  }
}

type MapState =
  | 'topics' | 'topics-loading' | 'topics-error' | 'shared-loading' | 'shared-error' | 'graph'
  | 'default' | 'shared' | 'unsure' | 'unsure-phone' | 'unsure-empty' | 'unsure-error' | 'unsure-many' | 'loading' | 'error'
  | 'skills' | 'skills-phone' | 'queue'
  | 'detail-stale' | 'detail-facts'

const stateDescription: Record<MapState, string> = {
  default: 'the store default section and view: Map, opened on Topics',
  topics: '835 local notes plus Engineering and Sales, with eight note citations',
  'topics-loading': 'a held first read behind the Topics skeleton',
  'topics-error': 'a failed first read in Topics',
  'shared-loading': 'local topics while the shared scan is pending',
  'shared-error': 'local topics after the shared scan fails',
  graph: 'the graph toolbar and counts',
  shared: 'the local vault and three shared brains on one graph',
  unsure: 'twelve waiting findings, one checked, the first expanded inline',
  'unsure-phone': 'the same findings in a 390px pane',
  'unsure-empty': 'the Unsure section with nothing waiting',
  'unsure-error': 'the Unsure section when the list cannot be read',
  'unsure-many': 'the Unsure section with sixty lines',
  skills: 'the Skills queue: three skill-edit proposals, the first (a diff) open in full',
  queue: 'one waiting list for findings and proposals',
  'skills-phone': 'proposals expanded inline in a 390px pane',
  loading: 'a held vault graph read behind the graph skeleton',
  error: 'a failed vault graph read',
  'detail-stale': 'a selected stale note with the age callout',
  'detail-facts': 'a selected note with facts nobody re-checked',
}

function mountState(host: HTMLElement, state: MapState) {
  return mountMapFixture(host, MemoryMapView, {
    section: state === 'queue' ? 'queue' : state.startsWith('unsure') ? 'unsure' : state.startsWith('skills') ? 'skills' : undefined,
    view: state.startsWith('topics') || state.startsWith('shared-') ? 'topics'
      : ['graph', 'shared', 'loading', 'error', 'detail-stale', 'detail-facts'].includes(state) ? 'graph' : undefined,
    selectedId: selectedIdFor(state),
  })
}

function renderState(state: MapState, paneWidth?: number) {
  return defineComponent({
    setup() {
      const host = ref<HTMLElement>()
      const fixture = shallowRef<ReturnType<typeof mountState>>()
      const error = ref('')
      onMounted(() => {
        try { fixture.value = mountState(host.value!, state) }
        catch (cause) { error.value = String(cause) }
      })
      onBeforeUnmount(() => fixture.value?.dispose())
      return () => h('div', {}, [
        h('p', `Synthetic ${state} fixture: production MemoryMapView with ${stateDescription[state]}.`),
        // The host supplies the pane width and the app's chat-pane container for queues.
        h('div', {
          ref: host,
          style: {
            container: 'chat-pane / inline-size',
            maxWidth: paneWidth === undefined ? undefined : `${paneWidth}px`,
            height: state === 'queue' || state.startsWith('skills') || state.startsWith('unsure')
              ? undefined : 'calc(100dvh - 108px)',
          },
        }),
        h('p', { role: 'status' }, `Fixture requests: ${fixture.value?.boundary.requests.length ?? 0}. Violations: ${fixture.value?.boundary.violations.length ?? 0}.`),
        error.value ? h('p', { role: 'alert' }, error.value) : null,
        ...(fixture.value?.boundary.violations ?? []).map((message) => h('p', { role: 'alert' }, message)),
      ])
    },
  })
}

const meta = {
  id: 'memory-map-view',
  title: 'Memory map/MemoryMapView',
  component: MemoryMapView,
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof MemoryMapView>
export default meta
type Story = StoryObj<typeof meta>

// Under the browser runner the fixture fence sees every transport the owner
// makes; these plays let late reporting arrive and then assert the ledger is
// empty and the story's own state is on screen.
async function assertSettled(canvas: Parameters<NonNullable<Story['play']>>[0]['canvas']) {
  await waitFor(() => expect(canvas.getByText(/Fixture requests: [1-9]/)).toBeTruthy())
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(canvas.queryAllByText(/Story network violation/).map(node => node.textContent)).toEqual([])
  expect(canvas.getByText(/Violations: 0\./)).toBeTruthy()
}

type PlayCanvas = Parameters<NonNullable<Story['play']>>[0]['canvas']

async function assertToolbarGeometry(canvas: PlayCanvas, wrapped = false) {
  const checked = await canvas.findByRole('button', { name: /due for review/ })
  await document.fonts.ready
  const track = canvas.getByRole('group', { name: 'View' })
  const filter = canvas.getByRole('combobox', { name: 'Which notes to show' })
  const toolbar = track.closest<HTMLElement>('.mm-toolbar')!
  const stats = checked.parentElement!
  const trackBox = track.getBoundingClientRect()
  const filterBox = filter.getBoundingClientRect()
  const statsBox = stats.getBoundingClientRect()
  const toolbarStyle = getComputedStyle(toolbar)
  expect(Math.abs(trackBox.height - filterBox.height), 'control heights').toBeLessThanOrEqual(0.5)
  if (wrapped && filterBox.top >= trackBox.bottom) {
    expect(Math.abs(trackBox.left - filterBox.left), 'stacked filter alignment').toBeLessThanOrEqual(0.5)
    expect(Math.abs(filterBox.top - trackBox.bottom - parseFloat(toolbarStyle.rowGap)), 'gap above filter').toBeLessThanOrEqual(0.5)
  } else {
    expect(Math.abs(trackBox.top - filterBox.top), 'control alignment').toBeLessThanOrEqual(0.5)
    expect(Math.abs(filterBox.left - trackBox.right - parseFloat(toolbarStyle.columnGap)), 'gap between controls').toBeLessThanOrEqual(0.5)
  }
  const radius = getComputedStyle(track).borderTopLeftRadius
  expect(getComputedStyle(filter).borderTopLeftRadius, 'filter radius').toBe(radius)
  expect(getComputedStyle(checked).borderTopLeftRadius, 'unchecked chip radius').toBe(radius)

  // Every count has the same type style; compare the numeral's text box,
  // so the unchecked chip can be taller without shifting its text off the row.
  const statsGap = parseFloat(getComputedStyle(stats).columnGap)
  const numbers = [...stats.querySelectorAll('strong')]
  for (const [index, number] of numbers.entries()) {
    const item = number.parentElement!.getBoundingClientRect()
    const previous = numbers[index - 1]
    const previousItem = previous?.parentElement?.getBoundingClientRect()
    if (previousItem && item.top < previousItem.bottom) {
      expect(Math.abs(number.getBoundingClientRect().top - previous.getBoundingClientRect().top), 'numeral alignment').toBeLessThanOrEqual(1)
      expect(Math.abs(item.left - previousItem.right - statsGap), 'gap between counts').toBeLessThanOrEqual(0.5)
    } else {
      expect(Math.abs(item.left - statsBox.left), 'start of a count row').toBeLessThanOrEqual(0.5)
    }
  }
  const toolbarBox = toolbar.getBoundingClientRect()
  expect(Math.abs((toolbarBox.right - statsBox.right) - (trackBox.left - toolbarBox.left)), 'symmetric page gutters').toBeLessThanOrEqual(0.5)
  expect(stats.scrollWidth).toBeLessThanOrEqual(stats.clientWidth + 1)
  if (wrapped) {
    expect(Math.abs(statsBox.top - filterBox.bottom - parseFloat(toolbarStyle.rowGap)), 'gap below the controls').toBeLessThanOrEqual(0.5)
    expect(Math.abs(statsBox.left - trackBox.left), 'left alignment after wrapping').toBeLessThanOrEqual(0.5)
  }
}

// Leave both view fields unseeded to exercise the store's initial selection.
export const Default: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded' }) } },
  render: () => renderState('default'),
  play: async ({ canvas, userEvent }) => {
    const track = await canvas.findByRole('group', { name: 'View' })
    const buttons = [...track.querySelectorAll('button')]
    expect(buttons.map(button => button.textContent?.trim())).toEqual(['Topics', 'Graph', 'List'])
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true')
    expect(await canvas.findByRole('region', { name: 'Topics' })).toBeVisible()
    expect(canvas.getByText('Memory · Map')).toBeTruthy()
    expect(canvas.queryByRole('complementary', { name: 'Always loaded' })).toBeNull()
    await userEvent.click(buttons[1])
    await assertToolbarGeometry(canvas)
    await userEvent.click(buttons[2])
    expect(await canvas.findByRole('table')).toBeVisible()
    await userEvent.click(buttons[0])
    expect(await canvas.findByRole('region', { name: 'Topics' })).toBeVisible()
    await assertSettled(canvas)
  },
}

const demoParameters = { fixture: { routes: mapRoutes({ graph: 'loaded', topics: true }) } }
const checkTopics: NonNullable<Story['play']> = async ({ canvas }) => {
  expect(await canvas.findByRole('button', { name: 'Connections only' })).toBeEnabled()
  expect(canvas.getByRole('checkbox', { name: 'Journals' })).not.toBeChecked()
  await assertSettled(canvas)
}

export const Topics: Story = {
  parameters: demoParameters, render: () => renderState('topics'), play: checkTopics,
}
export const TopicsPhone: Story = {
  parameters: demoParameters, render: () => renderState('topics', 390), play: checkTopics,
}
export const TopicCitations: Story = {
  parameters: demoParameters, render: () => renderState('topics'),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Connections only' }))
    expect(await canvas.findByText('Note citations · 8')).toBeVisible()
    await waitFor(() => expect(canvas.getByRole('button', { name: /Demo guide.*Sales/ })).toBeVisible())
    await waitFor(() => expect(canvas.getByRole('button', { name: /Migration guide.*Engineering/ })).toBeVisible())
    await assertSettled(canvas)
  },
}

const checkTopicsLoading: NonNullable<Story['play']> = async ({ canvas }) => {
  const skeleton = await canvas.findByRole('status', { name: 'Loading vault graph' })
  expect(skeleton.querySelectorAll('.controls')).toHaveLength(2)
  expect(skeleton.querySelectorAll('.territory .sk-dot')).toHaveLength(6)
  expect(canvas.queryByRole('group', { name: 'View' })).toBeNull()
  await assertSettled(canvas)
}
export const TopicsLoading: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'held' }) } },
  render: () => renderState('topics-loading'), play: checkTopicsLoading,
}
export const TopicsLoadingPhone: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'held' }) } },
  render: () => renderState('topics-loading', 390), play: checkTopicsLoading,
}
const checkTopicsError: NonNullable<Story['play']> = async ({ canvas }) => {
  expect(await canvas.findByRole('alert')).toHaveTextContent('Synthetic vault graph unavailable')
  expect(canvas.getByRole('button', { name: 'Retry' })).toBeEnabled()
  expect(canvas.queryByRole('region', { name: 'Topics' })).toBeNull()
  await assertSettled(canvas)
}
export const TopicsError: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'error' }) } },
  render: () => renderState('topics-error'), play: checkTopicsError,
}
export const TopicsErrorPhone: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'error' }) } },
  render: () => renderState('topics-error', 390), play: checkTopicsError,
}
export const SharedLoading: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', topics: true, sharedMode: 'held' }) } },
  render: () => renderState('shared-loading'),
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Loading shared brains…')).toBeVisible()
    expect(await canvas.findByRole('region', { name: 'Topics' })).toBeVisible()
    await assertSettled(canvas)
  },
}
export const SharedError: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', topics: true, sharedMode: 'error' }) } },
  render: () => renderState('shared-error'),
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Could not load shared brains.')).toBeVisible()
    expect(canvas.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(await canvas.findByRole('region', { name: 'Topics' })).toBeVisible()
    await assertSettled(canvas)
  },
}

// A narrow pane moves the counts to a separate row without changing the gutters.
export const ToolbarNarrow: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded' }) } },
  render: () => renderState('graph', 720),
  play: async ({ canvas }) => {
    await assertToolbarGeometry(canvas, true)
    await assertSettled(canvas)
  },
}

// A phone-width pane can wrap individual counts onto additional rows.
export const ToolbarPhone: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded' }) } },
  render: () => renderState('graph', 390),
  play: async ({ canvas }) => {
    await assertToolbarGeometry(canvas, true)
    await assertSettled(canvas)
  },
}

export const Shared: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', dense: true, shared: true }) } },
  render: () => renderState('shared'),
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Note citation ·', { exact: false })).toBeTruthy()
    expect(canvas.getByRole('region', { name: 'Vault graph' })).toBeTruthy()
    await assertSettled(canvas)
  },
}

export const Queue: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', skills: 'loaded' }) } },
  render: () => renderState('queue'),
  play: async ({ canvas, canvasElement, userEvent }) => {
    await waitFor(() => expect(canvasElement.querySelector('[data-queue-count]')?.textContent).toBe('15'))
    const proposal = canvasElement.querySelector<HTMLElement>('[data-skills-row]')!
    await userEvent.click(proposal)
    await waitFor(() => expect(proposal).toHaveAttribute('aria-expanded', 'true'))
    expect(canvasElement.querySelectorAll('.rq-row[aria-expanded="true"]')).toHaveLength(1)
    expect(canvasElement.querySelector('.pd-change-count')?.textContent).toBe('+2 −1')
    // Beside the list: one open window, its bars in view.
    const rail = canvas.getByRole('complementary', { name: 'Always loaded' })
    expect(rail.getBoundingClientRect().left).toBeGreaterThan(canvasElement.querySelector('.mq-list')!.getBoundingClientRect().right)
    await waitFor(() => expect(rail.querySelector('.guide-region-bar')).toBeVisible())
    expect(rail.querySelector('.dock-toggle')).toBeNull()
    await assertSettled(canvas)
  },
}

const NORTHWIND = 'Is the live Northwind deployment unaffected by the December 11 model retirement?'

// S skips without a write; Approve writes the tick and advances.
export const Unsure: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', skills: 'empty' }) } },
  render: () => renderState('unsure'),
  play: async ({ canvas, canvasElement, userEvent }) => {
    await waitFor(() => expect(canvas.getByRole('heading', { name: 'Waiting for you' })).toBeTruthy())
    expect(canvas.getByText('Memory · Queue')).toBeTruthy()
    await waitFor(() => expect(canvasElement.querySelector('[data-unsure-row]')?.textContent).toContain(NORTHWIND))
    expect(canvas.getByText('The live Northwind deployment uses no model that retires on December 11.')).toBeTruthy()
    // The destination note opens from the box.
    expect(canvas.getByText('projects/active/Northwind/Northwind.md').tagName).toBe('BUTTON')
    await waitFor(() => expect(canvasElement.querySelector('[data-queue-count]')?.textContent).toBe('12'))
    await userEvent.keyboard('s')
    await waitFor(() => expect(canvasElement.querySelector('[data-unsure-row][aria-expanded="true"]')?.textContent).toContain('Does the November 27'))
    expect(canvas.getByLabelText('Add context (optional)')).toBeTruthy()
    expect(canvas.queryByRole('button', { name: /^Approve: Does the November 27/ })).toBeNull()
    await userEvent.click(canvasElement.querySelector<HTMLElement>('[data-unsure-row]')!)
    await waitFor(() => expect(canvas.getByRole('button', { name: `Approve: ${NORTHWIND}` })).toBeEnabled())
    await userEvent.click(canvas.getByRole('button', { name: `Approve: ${NORTHWIND}` }))
    await waitFor(() => expect(canvas.getByText(`Approved “${NORTHWIND}”. The next Workspace care run saves it.`)).toBeTruthy())
    expect(canvas.getByRole('button', { name: 'Undo' })).toBeTruthy()
    await waitFor(() => expect(canvasElement.querySelector('[data-queue-count]')?.textContent).toBe('11'))
    await assertSettled(canvas)
  },
}

// Phone uses the same buttons and keeps other rows in reach.
export const UnsurePhone: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', skills: 'empty' }) } },
  render: () => renderState('unsure-phone', 390),
  play: async ({ canvas, canvasElement, userEvent }) => {
    await waitFor(() => expect(canvasElement.querySelectorAll('[data-unsure-row]')).toHaveLength(12))
    const approve = canvas.getByRole('button', { name: `Approve: ${NORTHWIND}` })
    await waitFor(() => expect(approve).toBeEnabled())
    expect(approve.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    expect(canvas.getByRole('button', { name: `Dismiss: ${NORTHWIND}` }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    await userEvent.click(approve)
    await waitFor(() => expect(canvasElement.querySelector('[data-unsure-row][aria-expanded="true"]')?.textContent).toContain('Does the November 27 summary'))
    expect(canvas.getByLabelText('Add context (optional)')).toBeTruthy()
    // Stacked below the list, Always loaded folds into its title bar.
    const toggle = canvas.getByRole('button', { name: 'Always loaded' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(toggle)
    await waitFor(() => expect(canvasElement.querySelector('.guide-region-bar')).toBeVisible())
    await assertSettled(canvas)
  },
}

const WEEKLY = 'Weekly summary: ask for the date range first'

// Memory · Skills: the open skill-edit proposals with the first expanded,
// its change as a diff (+2 −1), where it came from, and S moving to the next.
export const Skills: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', unsure: 'empty', skills: 'loaded' }) } },
  render: () => renderState('skills'),
  play: async ({ canvas, canvasElement, userEvent }) => {
    await waitFor(() => expect(canvasElement.querySelector('[data-skills-row][aria-expanded="true"]')?.textContent).toContain(WEEKLY))
    expect(canvas.getByText('Memory · Queue')).toBeTruthy()
    expect(canvasElement.querySelector('.pd-change-count')?.textContent).toBe('+2 −1')
    expect(canvas.getByRole('link', { name: 'Open the chat chat-a290cb48' })).toBeTruthy()
    await waitFor(() => expect(canvasElement.querySelector('[data-queue-count]')?.textContent).toBe('3'))
    await userEvent.keyboard('s')
    await waitFor(() => expect(canvasElement.querySelector('[data-skills-row][aria-expanded="true"]')?.textContent).toContain('Email drafts'))
    expect(canvas.getByText('proposed text')).toBeTruthy()
    await assertSettled(canvas)
  },
}

// The same proposal actions on a phone.
export const SkillsPhone: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', unsure: 'empty', skills: 'loaded' }) } },
  render: () => renderState('skills-phone', 390),
  play: async ({ canvas, canvasElement }) => {
    await waitFor(() => expect(canvasElement.querySelectorAll('[data-skills-row]')).toHaveLength(3))
    expect(canvas.getByRole('button', { name: `Approve in a chat: ${WEEKLY}` }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    expect(canvas.getByRole('button', { name: `Reject: ${WEEKLY}` }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    await assertSettled(canvas)
  },
}

export const UnsureEmpty: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', unsure: 'empty', skills: 'empty' }) } },
  render: () => renderState('unsure-empty'),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText('Nothing else is waiting.')).toBeTruthy())
    await assertSettled(canvas)
  },
}

export const UnsureError: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', unsure: 'error', skills: 'empty' }) } },
  render: () => renderState('unsure-error'),
  play: async ({ canvas }) => {
    expect(await canvas.findByText(/Could not read the list\. Synthetic Unsure read failure/)).toBeTruthy()
    expect(canvas.getByRole('button', { name: 'Try again' })).toBeTruthy()
    await assertSettled(canvas)
  },
}

export const UnsureMany: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', unsure: 'many', skills: 'empty' }) } },
  render: () => renderState('unsure-many'),
  play: async ({ canvas, canvasElement }) => {
    await waitFor(() => expect(canvas.getByRole('heading', { name: 'Waiting for you' })).toBeTruthy())
    await waitFor(() => expect(canvasElement.querySelectorAll('[data-unsure-row]')).toHaveLength(60))
    await waitFor(() => expect(canvasElement.querySelector('[data-queue-count]')?.textContent).toBe('60'))
    await assertSettled(canvas)
  },
}

// A held first vault read: the map body is the graph skeleton, no toolbar yet.
export const Loading: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'held' }) } },
  render: () => renderState('loading'),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByRole('status', { name: 'Loading vault graph' })).toBeTruthy())
    expect(canvas.queryByRole('group', { name: 'View' })).toBeNull()
    expect(canvas.queryByRole('region', { name: 'Vault graph' })).toBeNull()
    await assertSettled(canvas)
  },
}

// A failed first vault read: the error line, and neither skeleton nor drawing.
export const Error: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'error' }) } },
  render: () => renderState('error'),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText(/Synthetic vault graph unavailable/)).toBeTruthy())
    expect(canvas.queryByRole('status', { name: 'Loading vault graph' })).toBeNull()
    expect(canvas.queryByRole('region', { name: 'Vault graph' })).toBeNull()
    expect(canvas.queryByRole('group', { name: 'View' })).toBeNull()
    await assertSettled(canvas)
  },
}

// A stale note: the tile names the age and the rule, and links nowhere.
export const DetailStale: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', notes: [mapNoteIds.project] }) } },
  render: () => renderState('detail-stale'),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText(/Due for review. Note age:/)).toBeTruthy())
    expect(canvas.getByText(/waits 30 days between reviews/)).toBeTruthy()
    expect(canvas.queryByRole('link', { name: 'Review in To decide' })).toBeNull()
    await assertSettled(canvas)
  },
}

// A note with per-fact coverage: the facts list names the overdue bullet.
export const DetailFacts: Story = {
  parameters: { fixture: { routes: mapRoutes({ graph: 'loaded', notes: [mapNoteIds.facts] }) } },
  render: () => renderState('detail-facts'),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText(/Facts inside this note/)).toBeTruthy())
    expect(canvas.getByText('No verification date')).toBeTruthy()
    expect(canvas.getByText('Storybook fact recorded in the vault.')).toBeTruthy()
    expect(canvas.getByRole('button', { name: /Confirm: Storybook fact/ })).toBeTruthy()
    await assertSettled(canvas)
  },
}
