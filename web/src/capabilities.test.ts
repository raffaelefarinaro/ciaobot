// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { SETTINGS_NAV, SETTINGS_NAV_GROUPS } from './lib/settingsNav'
import { router } from './router'

const root = resolve('../ciao/stock/skills/ciao-capabilities')
const files = ['SKILL.md', ...readdirSync(resolve(root, 'references'))
  .filter(name => name.endsWith('.md')).map(name => `references/${name}`)]
const docs = files.map(file => ({ file, text: readFileSync(resolve(root, file), 'utf8') }))

it('checks help paths against the app router, excluding shell paths and CLI commands', () => {
  const paths = new Set<string>()
  for (const { file, text } of docs) {
    for (const match of text.matchAll(/`(\/[^`\s]+)`|\]\((\/[^)\s]+)\)/g)) {
      const path = match[1] ?? match[2]
      if (['/bin/sh', '/mcp', '/mcps'].includes(path) || path.startsWith('/api/')) continue
      const route = router.resolve(path.replace('<id>', 'example'))
      expect(route.matched.length, `${file}: ${path}`).toBeGreaterThan(0)
      expect(route.params, `${file}: ${path}`).not.toHaveProperty('pathMatch')
      if (route.path.startsWith('/settings/')) {
        expect(SETTINGS_NAV.some(item => item.to === path || item.path === path), `${file}: ${path}`).toBe(true)
      }
      paths.add(path)
    }
  }
  expect(paths).toContain('/memory')
})

it('checks Settings instructions against the English navigation labels', () => {
  const names = [...SETTINGS_NAV.map(item => item.name), ...SETTINGS_NAV_GROUPS.map(group => group.label)]
  const labels = new Set<string>()
  for (const { file, text } of docs) {
    for (const match of text.matchAll(/(?<!System )Settings → \[?/g)) {
      const instruction = text.slice(match.index + match[0].length, match.index + match[0].length + 60)
      const label = names.find(name => instruction.startsWith(name) && !/[\w-]/.test(instruction[name.length] ?? ''))
      expect(label, `${file}: Settings → ${instruction}`).toBeDefined()
      if (label) labels.add(label)
    }
  }
  expect(labels).toContain('Providers')
})
