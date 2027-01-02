// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import InlineMentionDialog from '../components/InlineMentionDialog.vue'
import { renderMarkdown, renderUserMarkdown } from '../lib/safeMarkdown'
import { useProjectStore } from '../stores/projects'
import { useItemPeekStore } from '../stores/itemPeek'
import { useFileViewerStore } from '../stores/fileViewer'
import { useInlineMentions } from './useInlineMentions'

const push = vi.hoisted(() => vi.fn())
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))
enableAutoUnmount(afterEach)
beforeEach(() => {
  setActivePinia(createPinia())
  push.mockClear()
})
afterEach(() => document.body.replaceChildren())

const id = 'a'.repeat(32)
const file = 'memory-vault/Mobile app/Navigation.md'
const hostile = '"><img src=x onerror=alert(1)>'
function setup() {
  const tasks = ref([{ id, title: hostile, lane: 'In review' }])
  const commands = ref([
    { name: 'review', source: 'skill' as const, description: hostile, path: '', argument_hint: '' },
    { name: 'preview', source: 'project' as const, description: 'Preview', path: '', argument_hint: '' },
  ])
  const mentions = useInlineMentions({
    workspace: 'personal', commands, tasks,
    agents: [{ name: 'reviewer', description: 'Reviews' }],
    projects: [
      { name: 'Mobile', project_id: 'mobile', workspace: 'personal' },
      { name: 'Restricted', project_id: 'work', workspace: 'work' },
      { name: 'Old', project_id: 'old', workspace: 'personal', archived: true },
    ],
    files: [{ path: 'Navigation.md', vault_path: file }],
  })
  const bubble = document.createElement('div')
  document.body.append(bubble)
  bubble.addEventListener('click', mentions.handleClick)
  return { mentions, tasks, commands, bubble }
}

describe('draft references', () => {
  const chat = 'chat-0123abcd'
  const read = (text: string) => setup().mentions.draft(text, new Map([[chat, 'Navigation fix']])).items
    .map(({ start, end, label, icon }) => [text.slice(start, end), label, !!icon])

  it('names every known reference in order and keeps its exact span', () => {
    expect(read(`/review with @reviewer: @chat/${chat}, @${file} @project/mobile @task/${id}.`)).toEqual([
      ['/review', '/review', false], ['@reviewer', '@reviewer', false], [`@chat/${chat}`, 'Navigation fix', true],
      [`@${file}`, 'Navigation.md', true], ['@project/mobile', 'Mobile', true], [`@task/${id}`, hostile, true],
    ])
  })

  it('leaves unknown, partial, embedded and code references as typed', () => {
    expect(read([
      `@unknown /rev me@reviewer @chat/chat-99999999 @chat/${chat}0 x@chat/${chat} @task/missing https://e.org/?q=@chat/${chat}`,
      `\`/review\` \`@chat/${chat}\``, '```', '/review', '```',
    ].join('\n'))).toEqual([])
    // A lone backtick is not code.
    expect(read('a ` then /review')).toHaveLength(1)
  })
})

describe.each([['user', renderUserMarkdown], ['assistant', renderMarkdown]] as const)('%s inline mentions', (_, markdown) => {
  it('uses inert text and routes verified references to the existing destinations', () => {
    const { mentions, bubble } = setup()
    const open = vi.spyOn(useFileViewerStore(), 'openLink').mockResolvedValue(true)
    const message = `/review /preview @reviewer @project/mobile @${file}, @task/${id}.`
    bubble.innerHTML = mentions.decorate(markdown(message), message)
    expect(bubble.querySelector('img')).toBeNull()
    expect(bubble.querySelectorAll('button svg.app-icon'), markdown(message)).toHaveLength(6)
    const buttons = bubble.querySelectorAll('button')
    expect([...buttons].map(b => b.textContent)).toEqual([
      '/review', '/preview', '@reviewer', 'Mobile', 'Navigation.md', `${hostile}In review`,
    ])
    expect(bubble.textContent?.trim().endsWith('.')).toBe(true)
    buttons[0].click()
    expect(mentions.detail.value).toEqual({ kind: 'Skill', name: '/review', description: hostile })
    buttons[1].click()
    expect(mentions.detail.value?.kind).toBe('Command')
    buttons[2].click()
    expect(mentions.detail.value?.description).toBe('Reviews')
    expect(push).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    expect(useItemPeekStore().target).toBeNull()
    buttons[3].click()
    expect(push).toHaveBeenCalledWith({ name: 'project', params: { projectId: 'mobile' } })
    buttons[4].click()
    expect(open).toHaveBeenCalledWith(file)
    buttons[5].querySelector('svg')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(useItemPeekStore().target).toEqual({ kind: 'task', id, workspace: 'personal' })
  })

  it('preserves code, existing links, URL paths, unknown, ambiguous and ineligible tokens', () => {
    const { mentions, commands } = setup()
    commands.value.push({ ...commands.value[0], source: 'project' })
    const raw = [
      '`/preview @reviewer` [@reviewer](https://example.org) https://example.org/preview',
      '/review /Preview /preview/child /preview.html me@reviewer @project/old @project/work @unknown',
      '```txt', `/preview @task/${id}`, '```',
    ].join('\n')
    const html = markdown(raw)
    expect(mentions.decorate(html, raw)).toBe(html)
  })

  it('tracks lane changes and refuses clicks after revocation or workspace switch', () => {
    const { mentions, tasks, bubble } = setup()
    const catalog = mentions.catalog.value
    tasks.value = tasks.value.map(row => ({ ...row }))
    expect(mentions.catalog.value).toBe(catalog)
    const raw = `@task/${id} @project/mobile`
    const html = markdown(raw)
    bubble.innerHTML = mentions.decorate(html, raw)
    tasks.value[0].lane = 'Done'
    expect(mentions.decorate(html, raw)).toContain('Done')
    tasks.value = []
    expect(mentions.decorate(html, raw)).toContain('Task unavailable')
    expect(mentions.decorate(html, raw)).not.toContain(id)
    bubble.querySelector('button')!.click()
    expect(useItemPeekStore().target).toBeNull()
    useProjectStore().activeWorkspace = 'work'
    bubble.querySelectorAll('button')[1].click()
    expect(push).not.toHaveBeenCalled()
    expect(mentions.decorate(html, raw)).not.toContain('Mobile')
  })

  it('leaves explicit file links alone and removes guessed links from unknown @paths', () => {
    const { mentions, bubble } = setup()
    const raw = '[@vault/Other.md](https://example.org) @vault/Unknown.md @reviewer see src/Example.md'
    bubble.innerHTML = mentions.decorate(markdown(raw), raw)
    expect(bubble.querySelector('a[href="https://example.org"]')?.textContent).toBe('@vault/Other.md')
    expect(bubble.querySelectorAll('a.file-link')).toHaveLength(1)
    expect(bubble.querySelector('a.file-link')?.textContent).toBe('src/Example.md')
    expect(bubble.textContent).toContain('@vault/Unknown.md')
  })
})

it.each(['Escape', 'Close'])('returns dialog focus to the opener on %s', async action => {
  const { bubble, mentions } = setup()
  mount(defineComponent({
    setup: () => () => h(InlineMentionDialog, { detail: mentions.detail.value, onClose: mentions.close }),
  }), { attachTo: document.body })
  bubble.innerHTML = mentions.decorate(renderMarkdown('/review'), '/review')
  const opener = bubble.querySelector('button')!
  opener.click()
  await flushPromises()
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain(hostile)
  expect(dialog.querySelector('img')).toBeNull()
  const close = dialog.querySelector('button')!
  expect(document.activeElement).toBe(close)
  if (action === 'Escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  else close.click()
  await flushPromises()
  expect(document.activeElement).toBe(opener)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})
