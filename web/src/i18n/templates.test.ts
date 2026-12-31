import { parse } from '@vue/compiler-sfc'
import { NodeTypes, type TemplateChildNode, type RootNode } from '@vue/compiler-core'
import { expect, it } from 'vitest'

/** Text a person reads or hears, other than what sits between tags. */
const SPOKEN = new Set(['title', 'aria-label', 'placeholder', 'alt', 'label', 'aria-description', 'aria-roledescription', 'aria-valuetext'])
const UNREAD = new Set(['code', 'pre', 'kbd'])
/** Names, units and samples that read the same in every language. */
const SAME_EVERYWHERE = new Set([
  'Agree', // the English button on huggingface.co
  'Android', 'Apple', 'Arena', 'Artificial Analysis', 'Ciaobot', 'Ciaobot for Mac', 'Ciaobot for Mac:', 'Fluid Speech Pro',
  'FluidVoice · CC BY 4.0', 'GitHub', 'OAuth', 'Windows / Linux',
  '+ Enter', 'Enter', 'ID', 'UTC', 'Europe/Rome', 'Europe/Zurich', '652 MB', 'worktree',
  'Image', // matches the "[Image N]" reference in the message
  '/Users/you/repos/my-app', '/absolute/path/to/ciaobot', 'mcp__server, Bash',
])

function untranslated(node: RootNode | TemplateChildNode): string[] {
  const found: string[] = []
  const add = (text: string) => {
    const clean = text.replace(/\s+/g, ' ').trim()
    if (/\p{L}{2}/u.test(clean) && !SAME_EVERYWHERE.has(clean)) found.push(clean)
  }
  if (node.type === NodeTypes.TEXT) add(node.content)
  if (node.type === NodeTypes.ELEMENT) {
    if (UNREAD.has(node.tag)) return found
    for (const prop of node.props) {
      if (prop.type === NodeTypes.ATTRIBUTE && prop.value && SPOKEN.has(prop.name)) add(prop.value.content)
    }
  }
  if (node.type === NodeTypes.ELEMENT || node.type === NodeTypes.ROOT) {
    for (const child of node.children) found.push(...untranslated(child))
  }
  return found
}

it('puts every readable template string through t', () => {
  const files = import.meta.glob<string>(
    ['../App.vue', '../components/**/*.vue'], { query: '?raw', eager: true, import: 'default' },
  )
  expect(Object.keys(files).length).toBeGreaterThan(100)
  const found = Object.entries(files).flatMap(([file, source]) => {
    const ast = parse(source, { filename: file, sourceMap: false }).descriptor.template?.ast
    return ast ? untranslated(ast).map(text => `${file}: ${text}`) : []
  })
  expect(found, 'Wrap the text in t() and add it to every catalog in src/i18n/catalogs').toEqual([])
})
