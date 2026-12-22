// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { h } from 'vue'
import { DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import ComposerOptionsMenu from '../ComposerOptionsMenu.vue'

let wrapper: VueWrapper | null = null

async function mountMenu(props: Record<string, unknown> = {}) {
  wrapper?.unmount()
  document.body.innerHTML = ''
  wrapper = mount(DropdownMenuRoot, {
    attachTo: document.body,
    props: { modal: false },
    slots: {
      default: () => [
        h(ComposerOptionsMenu, { modelDetail: 'DeepSeek V3.1', voiceAvailable: true, ...props }),
        h(DropdownMenuTrigger, { asChild: true }, () =>
          h('button', { class: 'composer-more-btn', type: 'button' }, 'Options')),
      ],
    },
  })
  await flushPromises()
  return wrapper
}

function trigger(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>('.composer-more-btn')!
}

function items(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
}

function nameOf(item: HTMLElement): string {
  const title = item.querySelector('.composer-option-title')?.textContent?.trim() ?? ''
  const detail = item.querySelector('.composer-option-detail')?.textContent?.trim() ?? ''
  return [title, detail].filter(Boolean).join(' ')
}

async function openMenu() {
  trigger().click()
  await flushPromises()
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('ComposerOptionsMenu', () => {
  it('names the current model and lists attach and dictate, with a divider before voice actions', async () => {
    await mountMenu()
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu')
    await openMenu()
    const names = items().map(nameOf)
    expect(names).toEqual([
      'Model DeepSeek V3.1',
      'Attach files Images and documents',
      'Dictate Speak your message',
    ])
    expect(document.body.querySelector('[role="separator"]')).not.toBeNull()
    expect(items().some(item => /Start voice mode/.test(item.textContent!))).toBe(false)
    items()[0].click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('model')).toHaveLength(1)
  })

  it('offers Attach a copy and Use in place on a native host', async () => {
    await mountMenu({ attachInPlace: true })
    await openMenu()
    const names = items().map(nameOf)
    expect(names.slice(0, 3)).toEqual([
      'Model DeepSeek V3.1',
      'Attach a copy Copies the file into the chat',
      'Use in place Inserts the path; nothing is copied',
    ])
    items()[1].click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('attach-copy')).toHaveLength(1)
    await mountMenu({ attachInPlace: true })
    await openMenu()
    items()[2].click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('attach-in-place')).toHaveLength(1)
  })

  it('shows Start voice mode on an empty composer and reports dictation states', async () => {
    await mountMenu({ canStartVoice: true })
    await openMenu()
    expect(items().map(nameOf)).toContain('Start voice mode Talk with Ciao')
    items()[2].click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('dictate')).toHaveLength(1)

    await mountMenu({ canStartVoice: true, dictating: true })
    await openMenu()
    expect(nameOf(items().find(item => /dictation/.test(item.textContent!))!)).toContain('Stop dictation')
    items()[2].click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('dictate')).toHaveLength(1)

    await mountMenu({ canStartVoice: true, preparing: true })
    await openMenu()
    expect(nameOf(items().find(item => /dictation/.test(item.textContent!))!)).toContain('Cancel dictation')
    items()[3].click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('start-voice')).toHaveLength(1)
  })

  it('summarises a single loop with Stop loop, and several loops without deleting just one', async () => {
    await mountMenu({ loopLabel: 'every 5 min · ends 14:30', loopCount: 1 })
    await openMenu()
    const single = items().map(nameOf)
    expect(single).toContain('Loop every 5 min · ends 14:30')
    expect(single).toContain('Stop loop')
    items().find(item => item.textContent!.includes('Stop loop'))!.click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('stop-loop')).toHaveLength(1)

    await mountMenu({ loopLabel: '2 loops', loopCount: 2 })
    await openMenu()
    const several = items().map(nameOf)
    expect(several).toContain('Loop 2 loops')
    expect(several.some(name => name.includes('Stop loop'))).toBe(false)
    items().find(item => item.textContent!.includes('2 loops'))!.click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('open-loop')).toHaveLength(1)
  })

  it('shows background work as a status row rather than an action', async () => {
    await mountMenu({ runningAgents: 1, runningShells: 2 })
    await openMenu()
    const status = document.body.querySelector('.composer-option-status')
    expect(status?.textContent).toContain('Running work')
    expect(status?.textContent).toContain('1 agent · 2 shells')
    expect(status?.getAttribute('role')).toBeNull()
  })

  it('disables voice actions while the microphone is busy', async () => {
    await mountMenu({ voiceBusy: true, canStartVoice: true })
    await openMenu()
    const dictate = items().find(item => item.textContent!.includes('Dictate'))!
    const start = items().find(item => item.textContent!.includes('Start voice mode'))!
    expect(dictate.getAttribute('aria-disabled')).toBe('true')
    expect(start.getAttribute('aria-disabled')).toBe('true')
    dictate.click()
    start.click()
    await flushPromises()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('dictate')).toBeUndefined()
    expect(wrapper!.getComponent(ComposerOptionsMenu).emitted('start-voice')).toBeUndefined()
  })
})
