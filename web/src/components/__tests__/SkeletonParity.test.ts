// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import SkeletonLoader from '../SkeletonLoader.vue'
import AutomationsListSkeleton from '../AutomationsListSkeleton.vue'
import SettingsListSkeleton from '../settings/SettingsListSkeleton.vue'
import SettingsProvidersSkeleton from '../settings/SettingsProvidersSkeleton.vue'

const components = resolve(process.cwd(), 'src/components')

/**
 * The anti-drift guards for first-load placeholders. A skeleton is only worth
 * having if it is the page's own shape, so these assertions pin the loaded
 * card's structure and the order of its parts (not pixels), and the one rule a
 * page cannot quietly skip — declare a variant.
 */
describe('skeleton parity', () => {
  it('every SkeletonLoader use declares its variant', () => {
    const files = readdirSync(components, { recursive: true })
      .map(String)
      .filter(file => file.endsWith('.vue'))
    const missing: string[] = []
    for (const file of files) {
      const source = readFileSync(join(components, file), 'utf8')
      for (const tag of source.match(/<SkeletonLoader\b[\s\S]*?>/g) ?? []) {
        if (!/\bvariant=/.test(tag)) missing.push(`${file}: ${tag.replace(/\s+/g, ' ').slice(0, 120)}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('the Providers placeholder is the card, and OpenCode is the second row with its inventory', () => {
    const wrapper = mount(SettingsProvidersSkeleton)
    const status = wrapper.get('[role="status"]')
    expect(status.attributes('aria-label')).toBe('Loading providers')
    expect(wrapper.get('.skeleton-shapes').attributes('aria-hidden')).toBe('true')

    expect(wrapper.findAll('.card')).toHaveLength(1)
    const providers = wrapper.findAll('[data-sk-provider]')
    expect(providers).toHaveLength(3)
    for (const provider of providers) {
      expect(provider.find('[data-sk-status]').exists()).toBe(true)
      expect(provider.find('[data-sk-verify]').exists()).toBe(true)
      expect(provider.find('[data-sk-provider-reconnect]').exists()).toBe(true)
      expect(provider.find('[data-sk-overflow]').exists()).toBe(true)
      expect(provider.findAll('[data-sk-default]')).toHaveLength(2)
    }
    // provider_registry's stable order is Claude, OpenCode, Codex: the
    // configured-provider inventory belongs under OpenCode, the second row,
    // and not under the first or third.
    expect(providers[0].find('[data-sk-inventory]').exists()).toBe(false)
    const inventory = providers[1].get('[data-sk-inventory]')
    expect(providers[2].find('[data-sk-inventory]').exists()).toBe(false)
    expect(inventory.findAll('[data-sk-inventory-row]')).toHaveLength(3)
    for (const row of inventory.findAll('[data-sk-inventory-row]')) {
      expect(row.find('[data-sk-reconnect]').exists()).toBe(true)
    }
    expect(inventory.findAll('[data-sk-connect]')).toHaveLength(1)
    // The inline defaults stay under the whole provider block, after OpenCode's
    // inventory, rather than splitting the inventory from its head.
    expect(providers[1].element.lastElementChild?.classList.contains('provider-inline-defaults')).toBe(true)
    // One head per provider row plus one per inventory row, all in the shared
    // 52px list box.
    expect(wrapper.findAll('.set-row-head')).toHaveLength(6)
  })

  it('the Settings field stack is the access form panel with its action row', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Loading access settings', variant: 'fields', count: 2 },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Loading access settings')
    const panel = wrapper.get('[data-sk-fields]')
    expect(panel.classes()).toContain('settings-form-panel')
    const fields = panel.findAll('.settings-field')
    expect(fields).toHaveLength(2)
    for (const field of fields) {
      expect(field.find('.ws-label .sk-line--label').exists()).toBe(true)
      expect(field.find('.sk-input').exists()).toBe(true)
    }
    const actions = panel.get('[data-sk-fields-actions]')
    expect(actions.classes()).toEqual(expect.arrayContaining(['action-row', 'settings-actions']))
    expect(actions.find('.sk-btn').exists()).toBe(true)
    // The action row is the panel's last child, as in the loaded form.
    expect(panel.element.lastElementChild).toBe(actions.element)
    expect(wrapper.findAll('.set-row')).toHaveLength(0)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Settings health placeholder is a dot, a title/path row and a sentence', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Scanning workspace health', variant: 'health', count: 3 },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Scanning workspace health')
    const rows = wrapper.findAll('[data-sk-health-row]')
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.classes()).toContain('health-row')
      const parts = [...row.element.children]
      expect(parts[0].classList.contains('health-dot')).toBe(true)
      expect(parts[1].classList.contains('health-main')).toBe(true)
      const titleRow = row.get('.health-title-row')
      expect(titleRow.element.firstElementChild?.classList.contains('health-title')).toBe(true)
      expect(titleRow.element.lastElementChild?.classList.contains('health-path')).toBe(true)
      expect(row.find('.health-main > .hint').exists()).toBe(true)
    }
    expect(wrapper.findAll('.set-row')).toHaveLength(0)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Settings asset placeholder is the skill row: chevron, name, badges and description', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Loading subagents', variant: 'assets', count: 4 },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Loading subagents')
    expect(wrapper.findAll('.skill-list')).toHaveLength(1)
    const rows = wrapper.findAll('[data-sk-asset-row]')
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(row.classes()).toContain('skill-row')
      const title = row.get('.skill-main > .skill-title-row')
      expect(title.element.firstElementChild?.classList.contains('sk-chevron')).toBe(true)
      expect(title.find('.skill-name .sk-line').exists()).toBe(true)
      expect(title.find('.skill-badges .sk-pill--tag').exists()).toBe(true)
      expect(row.find('.skill-description .sk-line').exists()).toBe(true)
    }
    expect(wrapper.findAll('.skill-section')).toHaveLength(0)
    expect(wrapper.findAll('.subsection-title')).toHaveLength(0)
    expect(wrapper.findAll('.set-row')).toHaveLength(0)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Settings skills placeholder keeps the two sectioned headings', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Loading skills', variant: 'skills', count: 4 },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Loading skills')
    const sections = wrapper.findAll('[data-sk-skill-section]')
    expect(sections).toHaveLength(2)
    for (const section of sections) {
      expect(section.classes()).toContain('skill-section')
      const heading = section.get('[data-sk-skill-heading]')
      expect(heading.classes()).toEqual(expect.arrayContaining(['subsection-title', 'subsection-title--spaced']))
      expect(heading.find('.sk-line').exists()).toBe(true)
      const list = section.get('.skill-list')
      expect(list.classes()).toContain('skill-list--section')
      expect(section.findAll('[data-sk-asset-row]')).toHaveLength(2)
    }
    expect(wrapper.findAll('.skill-list')).toHaveLength(2)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Settings login placeholder is the one key/value state row', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Checking this host', variant: 'login' },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Checking this host')
    expect(wrapper.findAll('.login-rows')).toHaveLength(1)
    const row = wrapper.get('[data-sk-login-row]')
    const parts = [...row.element.children]
    expect(parts.map(part => part.classList[0])).toEqual(['login-key', 'login-value', 'login-end'])
    expect(row.find('.login-value > .sk-login-state > .sk-login-dot').exists()).toBe(true)
    expect(row.find('.login-value > .sk-login-detail .sk-line').exists()).toBe(true)
    expect(row.find('.login-end > .sk-btn').exists()).toBe(true)
    expect(wrapper.findAll('.set-row')).toHaveLength(0)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Settings backup placeholder is the online-copy status, not a list row', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Checking your backup', variant: 'backup' },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Checking your backup')
    expect(wrapper.findAll('.sk-backup-status')).toHaveLength(1)
    expect(wrapper.get('.sk-backup-status').element.firstElementChild?.classList.contains('sk-backup-state-line')).toBe(true)
    expect(wrapper.find('.sk-backup-state-line .sk-backup-dot').exists()).toBe(true)
    expect(wrapper.findAll('.sk-backup-detail')).toHaveLength(3)
    expect(wrapper.findAll('.set-row')).toHaveLength(0)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Settings shared-brains placeholder is a bordered row with the loaded fields', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Checking the shared brains', variant: 'brains', count: 2 },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Checking the shared brains')
    expect(wrapper.findAll('.shared-brain-list')).toHaveLength(1)
    const rows = wrapper.findAll('[data-sk-brain-row]')
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.classes()).toContain('shared-brain-row')
      const head = row.get('.shared-brain-head')
      expect(head.find('.shared-brain-name .sk-line').exists()).toBe(true)
      expect(head.find('.shared-brain-actions').exists()).toBe(true)
      for (const part of ['identity', 'path', 'kind', 'status']) {
        expect(row.find(`.shared-brain-${part} .sk-line`).exists()).toBe(true)
      }
    }
    expect(wrapper.findAll('.set-row')).toHaveLength(0)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Settings archived placeholder is the archived-workspace row, with Restore on the right', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Loading archived workspaces', variant: 'archived', count: 2 },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Loading archived workspaces')
    expect(wrapper.findAll('.archived-list')).toHaveLength(1)
    const rows = wrapper.findAll('[data-sk-archived-row]')
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.classes()).toContain('archived-item')
      const text = row.get('.archived-item-text')
      expect(text.element.firstElementChild?.classList.contains('workspace-title')).toBe(true)
      expect(text.find('.hint .sk-line').exists()).toBe(true)
      expect(row.element.lastElementChild?.classList.contains('sk-btn')).toBe(true)
    }
    expect(wrapper.findAll('.set-row')).toHaveLength(0)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Settings MCP placeholder is one launch button per provider row', () => {
    const wrapper = mount(SettingsListSkeleton, {
      props: { label: 'Loading MCP servers', variant: 'mcp', count: 3 },
    })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Loading MCP servers')
    const rows = wrapper.findAll('[data-sk-mcp-row]')
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.classes()).toContain('mcp-open')
      expect(row.find('.sk-btn').exists()).toBe(true)
    }
    expect(wrapper.findAll('.set-row')).toHaveLength(0)
    expect(wrapper.findAll('.sk-tile')).toHaveLength(0)
  })

  it('the Automations placeholder is the section and one real row per automation', () => {
    const wrapper = mount(AutomationsListSkeleton, { props: { count: 3 } })
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Loading automations')
    expect(wrapper.findAll('.ov-section')).toHaveLength(1)
    expect(wrapper.findAll('.ov-head')).toHaveLength(1)
    expect(wrapper.findAll('[data-sk-automation-row]')).toHaveLength(3)
    // The schedules overview keeps its Recent runs rail; the Loops page does not.
    expect(wrapper.findAll('[data-sk-recent-run]')).toHaveLength(3)
    const loops = mount(AutomationsListSkeleton, { props: { count: 2, withRail: false } })
    expect(loops.findAll('[data-sk-recent-run]')).toHaveLength(0)
    expect(loops.find('.page-grid').classes()).toContain('page-grid--single')
    // The real row primitive, not a copied box.
    for (const row of wrapper.findAll('[data-sk-automation-row]')) {
      expect(row.classes()).toContain('list-row')
      expect(row.findAll('.list-row-title')).toHaveLength(1)
    }
  })

  it('a custom SkeletonLoader keeps the one status around the page shape', () => {
    const wrapper = mount(SkeletonLoader, {
      props: { label: 'Loading usage', variant: 'custom' },
      slots: { default: '<div class="usage-kpis"><span class="sk-line" /></div>' },
    })
    expect(wrapper.findAll('[role="status"]')).toHaveLength(1)
    expect(wrapper.get('.skeleton-shapes').attributes('aria-hidden')).toBe('true')
    expect(wrapper.findAll('.skeleton-row')).toHaveLength(0)
  })
})
