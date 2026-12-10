// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, nextTick, ref } from 'vue'
import ModelSelector, { type ModelSection } from '../ModelSelector.vue'

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

const SECTIONS: ModelSection[] = [
  { key: 'anthropic', label: 'Anthropic', models: ['haiku', 'sonnet', 'opus'] },
  { key: 'ollama_cloud', label: 'Ollama cloud', models: ['kimi-k2.7-code:cloud', 'glm-5.2:cloud'] },
  { key: 'ollama_local', label: 'Ollama local', models: ['llama3.1:latest'], badge: 'local' },
]

function mountSelector(props: Record<string, unknown> = {}, slots: Record<string, string> = {}) {
  return mount(ModelSelector, {
    attachTo: document.body,
    props: {
      sections: SECTIONS,
      ...props,
    },
    slots,
  })
}

describe('ModelSelector placement', () => {
  // Reka's Popper owns collision placement. jsdom has no layout engine, so
  // these tests pin the primitive contract (side/alignment/state) rather than
  // pretending that a zero-sized DOM node can report a browser coordinate.
  // The real viewport clamp is exercised by the browser suite and by
  // `popoverAnchor.test.ts`.
  it('uses a fixed Reka popover with the requested bottom-end placement', async () => {
    const wrapper = mountSelector({ triggerless: true, placement: 'bottom-end' })
    await flushPromises()

    const popover = wrapper.get('.model-selector__popover')
    expect(popover.attributes('role')).toBe('dialog')
    expect(popover.attributes('data-state')).toBe('open')
    expect(popover.attributes('data-side')).toBe('bottom')
    expect(popover.attributes('data-align')).toBe('end')
    expect(popover.classes()).toContain('model-selector__popover--placed')
    // No app-owned top/left writes can race Reka's fixed Popper transform.
    expect((popover.element as HTMLElement).style.left).toBe('')
    expect((popover.element as HTMLElement).style.top).toBe('')
  })

  it('maps a top-start request to Reka without changing the searchable content', async () => {
    const wrapper = mountSelector({ triggerless: true, placement: 'top-start' })
    await flushPromises()

    const popover = wrapper.get('.model-selector__popover')
    expect(popover.attributes('data-side')).toBe('top')
    expect(popover.attributes('data-align')).toBe('start')
    expect(wrapper.find('.model-selector__search').exists()).toBe(true)
  })
})

describe('ModelSelector', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it.each([false, true])('preserves newly moved focus when an open selector is removed (triggerless=%s)', async (triggerless) => {
    const key = ref(0)
    const Host = defineComponent({
      components: { ModelSelector },
      setup: () => ({ key, triggerless, sections: SECTIONS }),
      template: '<div><textarea /><ModelSelector v-if="!triggerless || !key" :key="key" :sections="sections" :triggerless="triggerless" /></div>',
    })
    const wrapper = mount(Host, { attachTo: document.body })
    if (!triggerless) await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()
    wrapper.get<HTMLInputElement>('.model-selector__search').element.focus()
    key.value++
    const prompt = wrapper.get<HTMLTextAreaElement>('textarea').element
    prompt.focus()
    await flushPromises()
    expect(document.activeElement).toBe(prompt)
    wrapper.unmount()
  })

  it('exposes the full trigger label as a title, since the label ellipsizes', () => {
    expect(
      mountSelector({ multiple: true, modelValue: [], emptyPlaceholder: 'Automatic default (a, b)' })
        .find('.model-selector__trigger').attributes('title'),
    ).toBe('Automatic default (a, b)')
    expect(
      mountSelector({ multiple: true, modelValue: ['haiku', 'glm-5.2:cloud'] })
        .find('.model-selector__trigger').attributes('title'),
    ).toBe('haiku, glm-5.2:cloud')
  })

  it('names the trigger after its row label and the current model', () => {
    const label = document.createElement('span')
    label.id = 'row-label'
    label.textContent = 'Default model'
    document.body.appendChild(label)
    const wrapper = mountSelector({ modelValue: 'sonnet', labelledBy: 'row-label' })

    const trigger = wrapper.get('.model-selector__trigger')
    const ids = (trigger.attributes('aria-labelledby') || '').split(' ')
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBe('row-label')
    // The second id is the trigger's own value, so the name reads
    // "Default model, sonnet" rather than the label alone.
    expect(document.getElementById(ids[1])?.textContent).toBe('sonnet')
    label.remove()
    wrapper.unmount()
  })

  it('keeps the trigger named by its text when no row label is given', () => {
    const wrapper = mountSelector({ modelValue: 'sonnet' })
    expect(wrapper.get('.model-selector__trigger').attributes('aria-labelledby')).toBeUndefined()
    wrapper.unmount()
  })

  it('opens on trigger click and renders sections', async () => {
    const wrapper = mountSelector()
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const items = wrapper.findAll('.model-selector__item')
    expect(items.length).toBe(6)
    expect(items.map((el) => el.text())).toContain('glm-5.2:cloud')
  })

  it('emits the selected model in single mode and closes', async () => {
    const wrapper = mountSelector()
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const item = wrapper.findAll('.model-selector__item').find((el) => el.text() === 'glm-5.2:cloud')
    await item!.trigger('click')
    await flushPromises()

    expect(wrapper.emitted('update:modelValue')).toEqual([['glm-5.2:cloud']])
    expect(wrapper.emitted('select')).toEqual([['glm-5.2:cloud', 'ollama_cloud']])
    expect(wrapper.find('.model-selector__popover').exists()).toBe(false)
  })

  it('toggles selection in multiple mode', async () => {
    const wrapper = mountSelector({ multiple: true, modelValue: [] })
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const items = wrapper.findAll('.model-selector__item')
    // SECTIONS order: haiku, sonnet, opus (Anthropic), kimi-k2.7-code:cloud, glm-5.2:cloud (Ollama cloud).
    const glm = items[4]
    const kimi = items[3]

    await glm.trigger('click')
    await flushPromises()
    // Parent would update modelValue; simulate it so the second click sees the prior selection.
    await wrapper.setProps({ modelValue: ['glm-5.2:cloud'] })
    await flushPromises()

    await kimi.trigger('click')
    await flushPromises()

    const emitted = wrapper.emitted('update:modelValue')
    expect(emitted!.length).toBe(2)
    expect(new Set(emitted![0]![0] as string[])).toEqual(new Set(['glm-5.2:cloud']))
    expect(new Set(emitted![1]![0] as string[])).toEqual(new Set(['glm-5.2:cloud', 'kimi-k2.7-code:cloud']))
    // Popover stays open in multi mode.
    expect(wrapper.find('.model-selector__popover').exists()).toBe(true)
  })

  it('filters sections by search query', async () => {
    const wrapper = mountSelector()
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const input = wrapper.find('.model-selector__search')
    await input.setValue('glm')
    await flushPromises()
    await nextTick()

    const visibleSections = wrapper.findAll('.model-selector__section')
    expect(visibleSections.length).toBe(1)
    expect(visibleSections[0].find('.model-selector__section-label').text()).toBe('Ollama cloud')
    expect(wrapper.findAll('.model-selector__item').length).toBe(1)
  })

  it('shows empty state when search has no matches', async () => {
    const wrapper = mountSelector()
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    await wrapper.find('.model-selector__search').setValue('nope')
    await flushPromises()
    await nextTick()

    expect(wrapper.find('.model-selector__empty').exists()).toBe(true)
  })

  it('dismisses on an outside pointer and returns focus to its trigger', async () => {
    const wrapper = mountSelector()
    const trigger = wrapper.get<HTMLButtonElement>('.model-selector__trigger')
    trigger.element.focus()
    await trigger.trigger('click')
    await flushPromises()
    expect(wrapper.find('.model-selector__popover').exists()).toBe(true)

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    await flushPromises()

    expect(wrapper.find('.model-selector__popover').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
  })

  it('keeps focus on a focusable outside click target', async () => {
    const wrapper = mountSelector()
    const outside = document.createElement('textarea')
    document.body.appendChild(outside)
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()

    outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    outside.focus() // The browser's pointerdown default action.
    await flushPromises()

    expect(wrapper.find('.model-selector__popover').exists()).toBe(false)
    expect(document.activeElement).toBe(outside)
    wrapper.unmount()
    outside.remove()
  })

  it.each([false, true])('does not restore focus over a navigation destination after selection (deferred=%s)', async (deferred) => {
    const destination = document.createElement('button')
    document.body.appendChild(destination)
    const wrapper = mountSelector({ onSelect: () => {
      if (deferred) nextTick(() => destination.focus())
      else destination.focus()
    } })
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()
    await wrapper.get('.model-selector__item').trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(destination)
    wrapper.unmount()
    destination.remove()
  })

  it('supports keyboard navigation and Enter selection without a pointer', async () => {
    const wrapper = mountSelector()
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const search = wrapper.get<HTMLInputElement>('.model-selector__search')
    search.element.focus()
    await search.trigger('keydown', { key: 'ArrowDown' })
    const first = wrapper.get<HTMLButtonElement>('.model-selector__item')
    expect(document.activeElement).toBe(first.element)
    await first.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(wrapper.emitted('update:modelValue')).toEqual([['haiku']])
    expect(wrapper.find('.model-selector__popover').exists()).toBe(false)
  })

  it.each([
    { key: 'ArrowDown', isComposing: true },
    { key: 'ArrowUp', isComposing: true },
    { key: 'ArrowDown', keyCode: 229 },
    { key: 'ArrowUp', keyCode: 229 },
  ])('leaves IME arrow navigation to the input: %o', async init => {
    const wrapper = mountSelector()
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()
    const search = wrapper.get<HTMLInputElement>('.model-selector__search').element
    search.focus()
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    search.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(search)
    expect(wrapper.find('.model-selector__popover').exists()).toBe(true)
    const ordinary = new KeyboardEvent('keydown', { key: init.key, bubbles: true, cancelable: true })
    search.dispatchEvent(ordinary)
    expect(ordinary.defaultPrevented).toBe(true)
    expect(document.activeElement?.classList.contains('model-selector__item')).toBe(true)
  })

  it.each([
    { key: 'Enter', isComposing: true },
    { key: ' ', isComposing: true },
    { key: 'Enter', keyCode: 229 },
    { key: ' ', keyCode: 229 },
  ])('does not select an option during composition: %o', async init => {
    const wrapper = mountSelector()
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()
    const item = wrapper.get<HTMLButtonElement>('.model-selector__item').element
    item.focus()
    const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
    item.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(wrapper.emitted('select')).toBeUndefined()
    expect(wrapper.find('.model-selector__popover').exists()).toBe(true)
  })

  it('closes on Escape and restores the trigger', async () => {
    const wrapper = mountSelector()
    const trigger = wrapper.get<HTMLButtonElement>('.model-selector__trigger')
    await trigger.trigger('click')
    await flushPromises()

    await wrapper.find('.model-selector__search').trigger('keydown', { key: 'Escape' })
    await flushPromises()

    expect(wrapper.find('.model-selector__popover').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])('keeps the picker open during IME Escape: %o', async init => {
    const wrapper = mountSelector()
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
    wrapper.get('.model-selector__search').element.dispatchEvent(event)
    await flushPromises()
    expect(event.defaultPrevented).toBe(false)
    expect(wrapper.find('.model-selector__popover').exists()).toBe(true)
    const layerEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
    window.dispatchEvent(layerEvent)
    await flushPromises()
    expect(wrapper.find('.model-selector__popover').exists()).toBe(true)
    await wrapper.get('.model-selector__search').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('.model-selector__popover').exists()).toBe(false)
  })

  it('does not restore the trigger when focus moves elsewhere after Escape', async () => {
    const outside = document.createElement('textarea')
    document.body.appendChild(outside)
    const wrapper = mountSelector()
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()

    const search = wrapper.get<HTMLInputElement>('.model-selector__search')
    search.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    outside.focus()
    await flushPromises()

    expect(wrapper.find('.model-selector__popover').exists()).toBe(false)
    expect(document.activeElement).toBe(outside)
    wrapper.unmount()
    outside.remove()
  })

  it('renders disabled sections with hint', async () => {
    const sections: ModelSection[] = [
      { key: 'openrouter', label: 'OpenRouter', models: ['openai/gpt-5.1'], disabled: true, hint: 'Set API key' },
    ]
    const wrapper = mountSelector({ sections })
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    expect(wrapper.find('.model-selector__section--disabled').exists()).toBe(true)
    expect(wrapper.find('.model-selector__hint').text()).toBe('Set API key')
  })

  it('renders per-model badges', async () => {
    const sections: ModelSection[] = [
      {
        key: 'ollama',
        label: 'Ollama',
        models: ['llama3.1:latest'],
        modelBadges: { 'llama3.1:latest': ['local', 'Haiku'] },
      },
    ]
    const wrapper = mountSelector({ sections })
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const badges = wrapper.findAll('.model-selector__item-badge').map((el) => el.text())
    expect(badges).toEqual(['local', 'Haiku'])
  })

  it('uses explicit active models instead of modelValue when provided', async () => {
    const wrapper = mountSelector({
      modelValue: 'sonnet',
      activeModels: ['kimi-k2.7-code:cloud'],
    })
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const activeModels = wrapper.findAll('.ms-item--active').map((el) => el.attributes('data-model'))
    expect(activeModels).toEqual(['kimi-k2.7-code:cloud'])
  })

  it('can render as a triggerless popup and emit close', async () => {
    const wrapper = mountSelector({ triggerless: true, mobileSheet: true })
    await flushPromises()

    expect(wrapper.find('.model-selector__trigger').exists()).toBe(false)
    expect(wrapper.find('.model-selector__popover').exists()).toBe(true)

    const closeButton = wrapper.get<HTMLButtonElement>('.model-selector__close')
    expect(closeButton.attributes('aria-label')).toBe('Close model picker')
    expect(closeButton.element.closest('[role="listbox"]')).toBeNull()
    await closeButton.trigger('click')
    expect(wrapper.emitted('close')).toEqual([['close']])
  })

  it('keeps the close button out of ordinary trigger-based pickers', async () => {
    const wrapper = mountSelector()
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()

    expect(wrapper.find('.model-selector__close').exists()).toBe(false)
  })

  it('keeps other triggerless pickers free of the mobile chat sheet header', async () => {
    const wrapper = mountSelector({ triggerless: true })
    await flushPromises()

    expect(wrapper.find('.model-selector__mobile-header').exists()).toBe(false)
  })

  it('closes a triggerless picker on Escape', async () => {
    const wrapper = mountSelector({ triggerless: true })
    await flushPromises()

    await wrapper.find('.model-selector__search').trigger('keydown', { key: 'Escape' })
    await flushPromises()

    expect(wrapper.emitted('close')).toEqual([['escape']])
  })

  it('keeps footer controls outside the listbox and keyboard operable', async () => {
    const wrapper = mountSelector({ triggerless: true }, { footer: '<button class="footer-action">Continue</button>' })
    await flushPromises()
    const button = wrapper.get<HTMLButtonElement>('.footer-action')
    expect(button.element.closest('[role="listbox"]')).toBeNull()
    button.element.focus()
    await button.trigger('keydown', { key: ' ' })
    expect(wrapper.emitted('select')).toBeUndefined()
    await button.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('select')).toBeUndefined()
  })

  it('preserves model arrow selection and Escape with a footer', async () => {
    const wrapper = mountSelector({ triggerless: true }, { footer: '<button class="footer-action">Continue</button>' })
    await flushPromises()
    const search = wrapper.get<HTMLInputElement>('.model-selector__search')
    search.element.focus()
    await search.trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(wrapper.get('.model-selector__item').element)
    await wrapper.get('.model-selector__item').trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(wrapper.findAll('.model-selector__item')[1].element)
    await wrapper.get('.model-selector__list').trigger('keydown', { key: 'Escape' })
    expect(wrapper.emitted('close')).toEqual([['escape']])

    const selected = mountSelector({ triggerless: true })
    await flushPromises()
    await selected.get('.model-selector__item').trigger('click')
    expect(selected.emitted('close')).toEqual([['other']])
  })

  it('section disabled changes do not steal footer focus', async () => {
    const wrapper = mountSelector({ triggerless: true }, { footer: '<button class="footer-action">Continue</button>' })
    await flushPromises()
    const button = wrapper.get<HTMLButtonElement>('.footer-action')
    button.element.focus()
    await wrapper.setProps({ sections: [{ ...SECTIONS[0], disabled: true }] })
    await nextTick()
    expect(document.activeElement).toBe(button.element)
    expect(wrapper.get('.model-selector__item').attributes('disabled')).toBeDefined()
    await wrapper.setProps({ sections: [{ ...SECTIONS[0], label: 'Updated' }] })
    await nextTick()
    expect(document.activeElement).toBe(button.element)
  })

  it('opening and changing the search query retain search behavior', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    const scrollIntoView = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    const wrapper = mountSelector({ triggerless: true, modelValue: 'sonnet' })
    await flushPromises()
    const search = wrapper.get<HTMLInputElement>('.model-selector__search')
    expect(document.activeElement).toBe(search.element)
    await search.setValue('glm')
    await flushPromises()
    expect(wrapper.findAll('.model-selector__item')).toHaveLength(1)
    expect(document.activeElement).toBe(search.element)
    // The list scrolls itself; nothing asks the page to scroll.
    expect(scrollIntoView).not.toHaveBeenCalled()
    wrapper.unmount()
    if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', descriptor)
    else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
  })

  // The chat's recovery picker carries its heading and its warning in the
  // header slot, above the searchable list.
  it('renders the header slot above the list', async () => {
    const wrapper = mountSelector(
      {},
      { header: '<p class="picker-heading">Choose a model to retry immediately</p>' },
    )
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const header = wrapper.get('.model-selector__header')
    expect(header.find('.picker-heading').text()).toBe('Choose a model to retry immediately')
    // The heading comes before the search field and the options.
    const search = wrapper.get('.model-selector__search-wrap')
    const listbox = wrapper.get('.model-selector__listbox')
    expect(header.element.nextElementSibling).toBe(search.element)
    expect(search.element.nextElementSibling).toBe(listbox.element)
  })
})

describe('ModelSelector model names', () => {
  const NAMED_SECTIONS: ModelSection[] = [
    {
      key: 'opencode',
      label: 'OpenCode',
      models: ['openai/gpt-5.6-luna'],
      modelLabels: { 'openai/gpt-5.6-luna': 'GPT-5.6 Luna' },
      modelBadges: { 'openai/gpt-5.6-luna': ['Default', 'openai'] },
    },
  ]

  beforeEach(() => {
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('shows the readable name and keeps the raw id in the title', async () => {
    const wrapper = mountSelector({ sections: NAMED_SECTIONS })
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    const item = wrapper.get('.model-selector__item')
    expect(item.find('.model-selector__item-label').text()).toBe('GPT-5.6 Luna')
    expect(item.attributes('title')).toBe('openai/gpt-5.6-luna')
    // The raw id still carries the selection, not the readable name.
    expect(item.attributes('data-model')).toBe('openai/gpt-5.6-luna')
    expect(item.attributes('role')).toBe('option')
    // The namespace the id states rides beside the readable name.
    expect(item.findAll('.model-selector__item-badge').map((el) => el.text())).toEqual([
      'Default',
      'openai',
    ])
  })

  it('names the selected model on the trigger', async () => {
    const wrapper = mountSelector({
      sections: NAMED_SECTIONS,
      modelValue: 'openai/gpt-5.6-luna',
    })

    expect(wrapper.get('.model-selector__trigger').text()).toContain('GPT-5.6 Luna')
  })

  it('finds a model by its technical id', async () => {
    const wrapper = mountSelector({ sections: NAMED_SECTIONS })
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    // The readable name reads "GPT-5.6 Luna", so only the raw id carries
    // "gpt-5.6-luna".
    await wrapper.find('.model-selector__search').setValue('gpt-5.6-luna')
    await flushPromises()
    await nextTick()

    expect(wrapper.findAll('.model-selector__item').length).toBe(1)
  })

  it('finds a model by the provider its id states', async () => {
    const wrapper = mountSelector({ sections: NAMED_SECTIONS })
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    await wrapper.find('.model-selector__search').setValue('openai')
    await flushPromises()
    await nextTick()

    expect(wrapper.findAll('.model-selector__item').length).toBe(1)
  })

  it('selects the raw id and sends nothing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const wrapper = mountSelector({ sections: NAMED_SECTIONS })
    await wrapper.find('.model-selector__trigger').trigger('click')
    await flushPromises()

    await wrapper.find('.model-selector__item').trigger('click')
    await flushPromises()

    expect(wrapper.emitted('update:modelValue')).toEqual([['openai/gpt-5.6-luna']])
    expect(wrapper.emitted('select')).toEqual([['openai/gpt-5.6-luna', 'opencode']])
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
})

describe('ModelSelector list keyboard and selection', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  async function openSelector(props: Record<string, unknown> = {}) {
    const wrapper = mountSelector(props)
    await wrapper.get('.model-selector__trigger').trigger('click')
    await flushPromises()
    return wrapper
  }

  it('keeps filtering when a character is typed on a highlighted row', async () => {
    const wrapper = await openSelector()
    const search = wrapper.get<HTMLInputElement>('.model-selector__search')
    await search.trigger('keydown', { key: 'ArrowDown' })
    const first = wrapper.get<HTMLButtonElement>('.model-selector__item')
    expect(document.activeElement).toBe(first.element)
    await first.trigger('keydown', { key: 'g' })
    await flushPromises()
    expect(search.element.value).toBe('g')
    expect(document.activeElement).toBe(search.element)
    expect(wrapper.findAll('.model-selector__item').map(item => item.attributes('data-model'))).toEqual(['glm-5.2:cloud'])
  })

  it('takes Backspace on a row back to the search field', async () => {
    const wrapper = await openSelector()
    const search = wrapper.get<HTMLInputElement>('.model-selector__search')
    await search.setValue('son')
    await search.trigger('keydown', { key: 'ArrowDown' })
    const row = wrapper.get<HTMLButtonElement>('.model-selector__item')
    expect(document.activeElement).toBe(row.element)
    await row.trigger('keydown', { key: 'Backspace' })
    await flushPromises()
    expect(search.element.value).toBe('so')
    expect(document.activeElement).toBe(search.element)
  })

  it('leaves modified keys alone on a row', async () => {
    const wrapper = await openSelector()
    await wrapper.get('.model-selector__search').trigger('keydown', { key: 'ArrowDown' })
    const row = wrapper.get<HTMLButtonElement>('.model-selector__item').element
    const event = new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true })
    row.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(row)
  })

  it('jumps to the first and last enabled rows with Home and End', async () => {
    const wrapper = await openSelector({
      sections: [
        ...SECTIONS,
        { key: 'remote', label: 'Remote', models: ['offline-model'], disabled: true, hint: 'Sign in first' },
      ],
    })
    await wrapper.get('.model-selector__search').trigger('keydown', { key: 'ArrowDown' })
    const rows = wrapper.findAll<HTMLButtonElement>('.model-selector__item')
    await rows[0].trigger('keydown', { key: 'End' })
    expect((document.activeElement as HTMLElement).dataset.model).toBe('llama3.1:latest')
    await wrapper.get('[data-model="llama3.1:latest"]').trigger('keydown', { key: 'Home' })
    expect((document.activeElement as HTMLElement).dataset.model).toBe('haiku')
  })

  it('wraps Up from the first row to the last enabled row, skipping a disabled provider', async () => {
    const wrapper = await openSelector({
      sections: [
        ...SECTIONS,
        { key: 'remote', label: 'Remote', models: ['offline-model'], disabled: true },
      ],
    })
    await wrapper.get('.model-selector__search').trigger('keydown', { key: 'ArrowDown' })
    await wrapper.get('[data-model="haiku"]').trigger('keydown', { key: 'ArrowUp' })
    expect((document.activeElement as HTMLElement).dataset.model).toBe('llama3.1:latest')
  })

  it('scrolls the current model into view in the list only, never the page', async () => {
    const pageScrolls: string[] = []
    const original = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { pageScrolls.push(this.dataset.model || '') }
    // A 200px list holding 600px of rows; the current row sits at 450-490.
    const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('model-selector__list') ? 600 : 0
    })
    const client = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('model-selector__list') ? 200 : 0
    })
    const setTop = vi.spyOn(Element.prototype, 'scrollTop', 'set')
    // jsdom applies no stylesheet; the list is the scroller, as its CSS says.
    const realStyle = window.getComputedStyle.bind(window)
    const style = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => (
      (el as Element).classList?.contains('model-selector__list')
        ? ({ ...realStyle(el, pseudo), overflowY: 'auto' } as CSSStyleDeclaration)
        : realStyle(el, pseudo)
    ))
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('model-selector__list')) return { top: 100, bottom: 300 } as DOMRect
      if (this.getAttribute('data-model') === 'llama3.1:latest') return { top: 450, bottom: 490 } as DOMRect
      return { top: 0, bottom: 0 } as DOMRect
    })
    try {
      await openSelector({ modelValue: 'llama3.1:latest' })
      await flushPromises()
      // 490 - 300: just enough to bring the row's bottom into the list.
      expect(setTop).toHaveBeenCalledWith(190)
      expect(pageScrolls).toEqual([])
    } finally {
      HTMLElement.prototype.scrollIntoView = original
      height.mockRestore()
      client.mockRestore()
      setTop.mockRestore()
      style.mockRestore()
      rect.mockRestore()
    }
  })

  it('marks the current model with a drawn check and aria-selected, not a text glyph', async () => {
    const wrapper = await openSelector({ modelValue: 'sonnet' })
    const current = wrapper.get('[data-model="sonnet"]')
    expect(current.attributes('aria-selected')).toBe('true')
    expect(current.find('.model-selector__tick svg').exists()).toBe(true)
    expect(wrapper.get('[data-model="opus"]').find('.model-selector__tick svg').exists()).toBe(false)
    expect(wrapper.get('.model-selector__popover').text()).not.toMatch(/[✓▾×]/)
  })

  it('offers an optional refresh icon beside the search input without clearing the query', async () => {
    const wrapper = mountSelector({ triggerless: true })
    await flushPromises()
    expect(wrapper.find('.model-selector__refresh').exists()).toBe(false)
    wrapper.unmount()

    const refreshable = mountSelector({ triggerless: true, refreshable: true })
    await flushPromises()
    const search = refreshable.get('.model-selector__search-wrap')
    const input = search.get('input')
    await input.setValue('sonnet')
    const refresh = search.get('.model-selector__refresh')
    expect(refresh.attributes('aria-label')).toBe('Refresh models')
    expect(refresh.find('svg').exists()).toBe(true)
    await refresh.trigger('click')
    expect(refreshable.emitted('refresh')).toEqual([[]])
    expect(input.element.value).toBe('sonnet')
    refreshable.unmount()
  })

  it('marks refresh as pending and disables repeated requests', async () => {
    const wrapper = mountSelector({ triggerless: true, refreshable: true, refreshing: true })
    await flushPromises()
    const refresh = wrapper.get('.model-selector__refresh')
    expect(refresh.attributes('disabled')).toBeDefined()
    expect(refresh.attributes('aria-busy')).toBe('true')
    expect(refresh.attributes('aria-label')).toBe('Refreshing models')
    wrapper.unmount()
  })
})

describe('ModelSelector aliases', () => {
  afterEach(() => { document.body.innerHTML = '' })

  it('names and highlights a stored alias by the row it stands for, never the raw value', async () => {
    const wrapper = mount(ModelSelector, {
      attachTo: document.body,
      props: {
        modelValue: 'default',
        sections: [{
          key: 'anthropic', label: 'Claude Code', models: ['opus', 'sonnet'],
          modelLabels: { opus: 'Opus 4.5', sonnet: 'Sonnet 4.5' }, modelAliases: { default: 'opus' },
        }],
      },
    })
    const trigger = wrapper.get('.model-selector__trigger')
    expect(trigger.text()).toContain('Opus 4.5')
    expect(trigger.text()).not.toMatch(/default/i)
    await trigger.trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-model="opus"]').attributes('aria-selected')).toBe('true')
    expect(wrapper.get('[data-model="sonnet"]').attributes('aria-selected')).toBe('false')
    wrapper.unmount()
  })
})
