import { computed, ref, shallowRef, watch, type App } from 'vue'

export const languages = {
  en: 'English',
  it: 'Italiano',
  de: 'Deutsch',
  fr: 'Français',
  es: 'Español',
  tr: 'Türkçe',
} as const
type Language = keyof typeof languages
type Preference = Language | 'auto'
const storageKey = 'ciao-interface-language'

function supported(value: string): value is Language {
  return Object.hasOwn(languages, value)
}

function readPreference(): Preference {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved && supported(saved)) return saved
  } catch { /* Private browsing may disable storage. */ }
  return 'auto'
}

function browserLanguages() {
  const matches: { language: Language; tag: string }[] = []
  if (typeof navigator === 'undefined') return matches
  for (const tag of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    try {
      const parsed = new Intl.Locale(tag)
      if (supported(parsed.language)) matches.push({ language: parsed.language, tag: parsed.toString() })
    } catch { /* Skip malformed tags and try the next preference. */ }
  }
  return matches
}

const preferred = ref(readPreference())
const browser = ref(browserLanguages())
export const languagePreference = computed({
  get: () => preferred.value,
  set(value: Preference) {
    preferred.value = value
    try {
      if (value === 'auto') localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, value)
    } catch { /* Keep the choice for this session. */ }
  },
})

export const locale = computed<Language>(() =>
  preferred.value === 'auto' ? browser.value[0]?.language ?? 'en' : preferred.value,
)
export const formatLocale = computed(() =>
  browser.value.find(entry => entry.language === locale.value)?.tag ?? locale.value,
)

type Catalog = Record<string, string>
const loaders = import.meta.glob<Catalog>('./catalogs/*.ts', { import: 'default' })
const catalogs = shallowRef<Partial<Record<Language, Catalog>>>({})

async function loadCatalog(language: Language) {
  if (catalogs.value[language]) return
  try {
    // Keep the result under its own language if the user switched while loading.
    const messages = await loaders[`./catalogs/${language}.ts`]()
    catalogs.value = { ...catalogs.value, [language]: messages }
  } catch {
    // Offline on first use: show the original strings and retry on the next switch.
  }
}

export function t(english: string): string {
  if (locale.value === 'en') return english
  const messages = catalogs.value[locale.value]
  return messages && Object.hasOwn(messages, english) ? messages[english] : english
}

/** Tell the Mac or iPhone app, whose own text and widgets follow this choice. */
function reportPreference() {
  try {
    const { webkit } = window as unknown as { webkit?: { messageHandlers?: Record<string, { postMessage(value: string): void } | undefined> } }
    webkit?.messageHandlers?.ciaobotLanguage?.postMessage(preferred.value)
  } catch { /* Older apps and browsers keep the system language. */ }
}

export function installI18n(app: App) {
  preferred.value = readPreference()
  function refresh() { browser.value = browserLanguages() }
  refresh()
  window.addEventListener('languagechange', refresh)
  const stop = watch(locale, language => {
    document.documentElement.lang = language
    if (language !== 'en') void loadCatalog(language)
  }, { immediate: true, flush: 'sync' })
  const stopReporting = watch(preferred, reportPreference, { immediate: true })
  app.onUnmount(() => {
    stop()
    stopReporting()
    window.removeEventListener('languagechange', refresh)
  })
}
