// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const load = vi.fn(() => ({
  default: { 'Interface language': 'Lingua dell’interfaccia' },
}))

beforeEach(() => {
  vi.resetModules()
  load.mockClear()
  vi.doMock('./catalogs/it', load)
})

afterEach(() => {
  vi.doUnmock('./catalogs/it')
  vi.restoreAllMocks()
  localStorage.clear()
  document.documentElement.lang = ''
})

async function picker() {
  const { installI18n } = await import('./index')
  const { default: SettingsLanguage } = await import('../components/settings/SettingsLanguage.vue')
  return mount(SettingsLanguage, { global: { plugins: [installI18n] } })
}

it('skips catalogs in English and keeps the latest choice when an import finishes late', async () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en'])
  const wrapper = await picker()
  try {
    await vi.dynamicImportSettled()
    expect(load).not.toHaveBeenCalled()
    const select = wrapper.get('select')
    const italian = select.setValue('it')
    const english = select.setValue('en')
    await Promise.all([italian, english])
    await vi.dynamicImportSettled()
    expect(load).toHaveBeenCalledOnce()
    expect(wrapper.get('label').text()).toBe('Interface language')
    expect(document.documentElement.lang).toBe('en')
  } finally {
    wrapper.unmount()
  }
})

it('loads only the active language', async () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['de-CH'])
  const wrapper = await picker()
  try {
    await vi.dynamicImportSettled()
    expect(wrapper.get('label').text()).toBe('Sprache der Benutzeroberfläche')
    expect(load).not.toHaveBeenCalled()
  } finally {
    wrapper.unmount()
  }
})

it('follows the first supported browser preference, preserving regional formats', async () => {
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ja', 'bad_tag', 'de-CH', 'en'])
  localStorage.setItem('ciao-interface-language', 'unknown')
  const wrapper = await picker()
  const { formatLocale, locale, t } = await import('./index')
  try {
    expect(wrapper.get('select').element.value).toBe('auto')
    expect(locale.value).toBe('de')
    expect(formatLocale.value).toBe('de-CH')
    expect(document.documentElement.lang).toBe('de')
    languages.mockReturnValue(['fr-CA'])
    window.dispatchEvent(new Event('languagechange'))
    expect(document.documentElement.lang).toBe('fr')
    expect(formatLocale.value).toBe('fr-CA')
    languages.mockReturnValue(['ja-JP'])
    window.dispatchEvent(new Event('languagechange'))
    expect(locale.value).toBe('en')
    expect(t('constructor')).toBe('constructor')
  } finally {
    wrapper.unmount()
  }
})

it('switches in place, restores the override, and returns to automatic matching', async () => {
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-GB'])
  let wrapper = await picker()
  const { formatLocale, t } = await import('./index')
  try {
    expect(wrapper.findAll('option').map(o => o.element.value).sort()).toEqual(['auto', 'de', 'en', 'es', 'fr', 'it', 'tr'])
    await wrapper.get('select').setValue('it')
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(wrapper.get('label').text()).toBe('Lingua dell’interfaccia')
    expect(t('Uncatalogued label')).toBe('Uncatalogued label')
    expect(t('constructor')).toBe('constructor')
    expect(formatLocale.value).toBe('it')
    expect(localStorage.getItem('ciao-interface-language')).toBe('it')
    wrapper.unmount()
    vi.resetModules()
    wrapper = await picker()
    expect(wrapper.get('select').element.value).toBe('it')
    languages.mockReturnValue(['tr-TR'])
    window.dispatchEvent(new Event('languagechange'))
    expect(document.documentElement.lang).toBe('it')
    await wrapper.get('select').setValue('auto')
    expect(document.documentElement.lang).toBe('tr')
    expect(localStorage.getItem('ciao-interface-language')).toBeNull()
  } finally {
    wrapper.unmount()
  }
})

it('falls back to English when the catalog chunk is unavailable', async () => {
  load.mockImplementationOnce(() => { throw new Error('Offline') })
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['it'])
  const wrapper = await picker()
  try {
    await vi.dynamicImportSettled()
    expect(load).toHaveBeenCalledOnce()
    expect(wrapper.get('label').text()).toBe('Interface language')
  } finally {
    wrapper.unmount()
  }
})

it('keeps the picker usable when storage is blocked', async () => {
  vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('Blocked') })
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Blocked') })
  const wrapper = await picker()
  try {
    await wrapper.get('select').setValue('es')
    expect(document.documentElement.lang).toBe('es')
  } finally {
    wrapper.unmount()
  }
})

it('tells the native app about the choice now and on every change', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('webkit', { messageHandlers: { ciaobotLanguage: { postMessage } } })
  const wrapper = await picker()
  try {
    await wrapper.get('select').setValue('es')
    await wrapper.get('select').setValue('auto')
    expect(postMessage.mock.calls).toEqual([['auto'], ['es'], ['auto']])
  } finally {
    wrapper.unmount()
    vi.unstubAllGlobals()
  }
})
