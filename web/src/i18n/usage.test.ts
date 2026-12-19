// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import UsageBreakdown from '../components/UsageBreakdown.vue'
import { formatDelta, normalizeUsageStats } from '../lib/usageStats'
import { periodLabel, rangeLabel } from '../lib/usageRanges'
import { installI18n, languagePreference } from './index'

it('ignores malformed dates before formatting the heatmap', () => {
  const stats = normalizeUsageStats({ daily_messages: [{ date: '2026-13-01', count: 1 }] }, 30)
  expect(stats.daily_messages).toEqual([])
})

it('updates usage captions, calendar labels and percentages without changing project names', async () => {
  const stats = normalizeUsageStats({
    daily_messages: [{ date: '2026-01-01', count: 1 }],
    projects: [{ name: 'Activity', messages: 1 }],
    hours: [1],
  }, 30)
  const wrapper = mount(UsageBreakdown, {
    props: { stats, rangeDays: 30 }, global: { plugins: [installI18n] },
  })
  try {
    languagePreference.value = 'tr'
    await vi.dynamicImportSettled()
    expect(rangeLabel(30)).toBe('30 gün')
    expect(periodLabel(7)).toContain('7 gün')
    expect(wrapper.get('.usage-heat-months').text()).toBe('Oca')
    expect(wrapper.get('.usage-heat [aria-label]').attributes('aria-label')).toContain('1 mesaj')
    expect(wrapper.get('.usage-hour').attributes('title')).toBe('00:00 · 1 mesaj')
    expect(wrapper.get('.usage-bar-name').text()).toBe('Activity')
    expect(wrapper.text()).toContain('son 30 gün')
    expect(formatDelta(120, 100)).toBe('+%20')
  } finally {
    languagePreference.value = 'auto'
    wrapper.unmount()
  }
})
