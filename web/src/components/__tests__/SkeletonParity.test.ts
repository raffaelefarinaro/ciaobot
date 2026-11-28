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
 * having if it is the page's own shape, so these assertions pin the structural
 * counts of the pieces that replace content (not pixels): the provider card's
 * three rows and their controls, Settings list rows, Automation rows, and the
 * one rule a page cannot quietly skip — declare a variant.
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

  it('the Providers placeholder is the card and the three provider rows', () => {
    const wrapper = mount(SettingsProvidersSkeleton)
    const status = wrapper.get('[role="status"]')
    expect(status.attributes('aria-label')).toBe('Loading providers')
    expect(wrapper.get('.skeleton-shapes').attributes('aria-hidden')).toBe('true')

    expect(wrapper.findAll('.card')).toHaveLength(1)
    expect(wrapper.findAll('[data-sk-provider]')).toHaveLength(3)
    expect(wrapper.findAll('[data-sk-status]')).toHaveLength(3)
    expect(wrapper.findAll('[data-sk-verify]')).toHaveLength(3)
    expect(wrapper.findAll('[data-sk-provider-reconnect]')).toHaveLength(3)
    expect(wrapper.findAll('[data-sk-overflow]')).toHaveLength(3)
    expect(wrapper.findAll('[data-sk-default]')).toHaveLength(6)
    // One head per provider row plus one per inventory row, all in the shared
    // 52px list box.
    expect(wrapper.findAll('.set-row-head')).toHaveLength(6)
    // OpenCode's inventory, then the Connect provider row.
    expect(wrapper.findAll('[data-sk-inventory-row]')).toHaveLength(3)
    expect(wrapper.findAll('[data-sk-reconnect]')).toHaveLength(3)
    expect(wrapper.findAll('[data-sk-connect]')).toHaveLength(1)
  })

  it('the Settings list placeholder keeps one row per item and the same parts', () => {
    const rows = mount(SettingsListSkeleton, { props: { label: 'Loading skills', count: 4 } })
    expect(rows.get('[role="status"]').attributes('aria-label')).toBe('Loading skills')
    expect(rows.findAll('[data-sk-row]')).toHaveLength(4)
    expect(rows.findAll('.set-row-head')).toHaveLength(4)
    expect(rows.findAll('.sk-line--title')).toHaveLength(4)
    expect(rows.findAll('.sk-line--sub')).toHaveLength(4)
    expect(rows.findAll('.set-row-actions')).toHaveLength(4)

    const fields = mount(SettingsListSkeleton, {
      props: { label: 'Loading access settings', variant: 'fields', count: 3 },
    })
    expect(fields.findAll('[data-sk-fields] .settings-field')).toHaveLength(3)
    expect(fields.findAll('.sk-input')).toHaveLength(3)
    expect(fields.findAll('.set-row')).toHaveLength(0)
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
