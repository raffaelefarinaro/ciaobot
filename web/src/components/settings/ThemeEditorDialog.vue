<template>
  <DialogRoot :open="open" modal @update:open="onOpenChange">
    <!-- Portalled: Settings sits inside a container-type pane, which would
         otherwise become the containing block of this fixed overlay. -->
    <DialogPortal>
      <DialogOverlay as-child>
        <div class="confirm-backdrop">
          <DialogContent class="confirm-card colors-card colors-card--wide" aria-modal="true">
            <DialogTitle as="p" class="confirm-title">{{ themeId ? t('Edit theme') : t('New theme') }}</DialogTitle>
            <DialogDescription as="p" class="confirm-message">
              {{ t('Pick a background, a text colour and one colour for each kind of information. Surfaces and borders follow from them, and a colour that would be hard to read is adjusted.') }}
              {{ t('Leave a kind of information empty to keep its automatic colour.') }}
            </DialogDescription>
            <div class="colors-name">
              <label class="colors-label" for="theme-editor-name">{{ t('Theme name') }}</label>
              <input
                id="theme-editor-name"
                v-model="label"
                class="colors-hex"
                type="text"
                autocomplete="off"
                :maxlength="USER_THEME_LABEL_MAX"
              >
            </div>
            <div class="colors-type">
              <div>
                <span class="colors-label">{{ t('Body font') }}</span>
                <SettingsRadioGroup v-model="font" :label="t('Body font')" :options="BODY_FONT_OPTIONS" />
              </div>
              <div>
                <span class="colors-label">{{ t('Text contrast') }}</span>
                <SettingsRadioGroup v-model="contrast" :label="t('Text contrast')" :options="TEXT_CONTRAST_OPTIONS" />
              </div>
            </div>
            <div class="colors-sides">
              <section v-for="section in sections" :key="section.mode" class="colors-section">
                <h3 class="colors-heading">{{ section.label }}</h3>
                <div v-for="field in FIELDS" :key="field.key" class="colors-row">
                  <label class="colors-label" :for="`theme-${section.mode}-${field.key}`">{{ field.label }}</label>
                  <input
                    class="colors-swatch"
                    type="color"
                    :aria-label="`${section.label} ${field.label.toLowerCase()} ${t('colour')}`"
                    :value="pickerValue(section.mode, field.key)"
                    @input="setColor(section.mode, field.key, ($event.target as HTMLInputElement).value)"
                  >
                  <input
                    :id="`theme-${section.mode}-${field.key}`"
                    class="colors-hex"
                    type="text"
                    inputmode="text"
                    spellcheck="false"
                    autocomplete="off"
                    :aria-label="`${section.label} ${field.label.toLowerCase()} hex`"
                    :placeholder="isInk(field.key) ? t('Automatic') : undefined"
                    :value="draft[section.mode][field.key]"
                    @input="setColor(section.mode, field.key, ($event.target as HTMLInputElement).value)"
                  >
                </div>
                <div class="colors-preview colors-preview--roles" :style="previewStyle(section.mode)" aria-hidden="true">
                  <p class="colors-preview-heading">{{ t('Headings') }}</p>
                  <p>
                    {{ t('Text') }} ·
                    <strong class="colors-preview-emphasis">{{ t('Emphasis') }}</strong> ·
                    <code class="colors-preview-code">{{ t('Code') }}</code> ·
                    <span class="colors-preview-link">{{ t('Links') }}</span>
                  </p>
                  <p>
                    <span class="colors-preview-project">{{ t('Projects') }}</span> ·
                    <span class="colors-preview-workspace">{{ t('Workspaces') }}</span>
                  </p>
                </div>
                <p
                  class="colors-status"
                  :class="{ 'hint--warn': !section.ok }"
                  role="status"
                >
                  {{ section.status }}
                </p>
              </section>
            </div>
            <p v-if="error" class="action-result --error" role="alert">{{ error }}</p>
            <div class="confirm-actions">
              <button
                v-if="themeId"
                class="confirm-action confirm-action--cancel colors-reset"
                type="button"
                :disabled="saving"
                @click="remove"
              >
                {{ t('Delete theme') }}
              </button>
              <DialogClose as-child>
                <button class="confirm-action confirm-action--cancel" type="button" :disabled="saving">
                  {{ t('Cancel') }}
                </button>
              </DialogClose>
              <button
                class="confirm-action confirm-action--primary"
                type="button"
                :disabled="!canSave"
                @click="apply"
              >
                {{ t('Save theme') }}
              </button>
            </div>
          </DialogContent>
        </div>
      </DialogOverlay>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, reactive, ref, watch } from 'vue'
import { useAppearanceSettings } from '../../composables/useAppearanceSettings'
import SettingsRadioGroup from './SettingsRadioGroup.vue'
import {
  INK_ROLES,
  USER_THEME_LABEL_MAX,
  bodyText,
  newUserThemeId,
  readableOn,
  userPaletteTokens,
  userThemeFrom,
  type BodyFont,
  type InkRole,
  type TextContrast,
  type UserPalette,
  type UserTheme,
} from '../../lib/colorThemes'
import { checkCustomPair, parseHex, toHex, type ThemeMode } from '../../lib/contrast'

type FieldKey = 'bg' | 'fg' | InkRole
type Draft = Record<FieldKey, string>

/**
 * `themeId` is the person's theme being edited, or `null` for a new one, which
 * starts as a copy of `base` (the theme that was selected).
 */
const props = defineProps<{ open: boolean; themeId: string | null; base: string }>()
const emit = defineEmits<{ 'update:open': [open: boolean] }>()

const FIELDS: { key: FieldKey; label: string }[] = [
  { key: 'bg', get label() { return t('Background') } },
  { key: 'fg', get label() { return t('Text') } },
  { key: 'heading', get label() { return t('Headings') } },
  { key: 'emphasis', get label() { return t('Emphasis') } },
  { key: 'code', get label() { return t('Code') } },
  { key: 'link', get label() { return t('Links') } },
  { key: 'project', get label() { return t('Projects') } },
  { key: 'workspace', get label() { return t('Workspaces') } },
]
const MODES: { mode: ThemeMode; label: string }[] = [
  { mode: 'dark', get label() { return t('Dark theme') } },
  { mode: 'light', get label() { return t('Light theme') } },
]

// Each option is drawn in its own face so the choice is visible before it is made.
const BODY_FONT_OPTIONS = computed<{ value: BodyFont; label: string; fontFamily: string }[]>(() => [
  { value: 'system', label: t('System'), fontFamily: 'var(--font-sans)' },
  { value: 'serif', label: t('Serif'), fontFamily: 'var(--font-serif)' },
  { value: 'mono', label: t('Mono'), fontFamily: 'var(--font-mono)' },
])
const TEXT_CONTRAST_OPTIONS = computed<{ value: TextContrast; label: string }[]>(() => [
  { value: 'normal', label: t('Normal') },
  { value: 'soft', label: t('Soft') },
])

const { settings, save } = useAppearanceSettings()
const font = ref<BodyFont>('system')
const contrast = ref<TextContrast>('normal')
const label = ref('')
const draft = reactive<Record<ThemeMode, Draft>>({ dark: blank(), light: blank() })
const seed = reactive<Record<ThemeMode, Draft>>({ dark: blank(), light: blank() })
const error = ref('')
const saving = ref(false)

function blank(): Draft {
  return { bg: '', fg: '', heading: '', emphasis: '', code: '', link: '', project: '', workspace: '' }
}

/** An ink may stay empty: the app then uses its own colour for that kind. */
function isInk(key: FieldKey): boolean {
  return key !== 'bg' && key !== 'fg'
}

function filled(palette: UserPalette): Draft {
  const side = blank()
  for (const { key } of FIELDS) side[key] = palette[key] ?? ''
  return side
}

watch(() => props.open, (open) => {
  if (!open) return
  error.value = ''
  const themes = settings.value.custom_themes
  const source = props.themeId && themes[props.themeId]
    ? themes[props.themeId]
    : userThemeFrom(props.base, t('My theme'), themes)
  label.value = source.label
  font.value = source.font ?? 'system'
  contrast.value = source.contrast ?? 'normal'
  for (const { mode } of MODES) {
    seed[mode] = filled(source[mode])
    draft[mode] = { ...seed[mode] }
  }
}, { immediate: true })

/** The side as stored: every colour given normalised to `#rrggbb`, or `null` while one is not a colour. */
function normalised(mode: ThemeMode): UserPalette | null {
  const side: Partial<Record<FieldKey, string>> = {}
  for (const { key } of FIELDS) {
    if (isInk(key) && !draft[mode][key]) continue
    const rgb = parseHex(draft[mode][key])
    if (!rgb) return null
    side[key] = toHex(rgb)
  }
  return side as UserPalette
}

const sections = computed(() => MODES.map(({ mode, label: name }) => {
  const pair = checkCustomPair(draft[mode], t)
  const side = normalised(mode)
  if (!pair.ok) return { mode, label: name, ok: false, status: pair.reason }
  if (!side) return { mode, label: name, ok: false, status: t('Enter colours like #1a1a2e.') }
  return { mode, label: name, ok: true, status: `${pair.ratio.toFixed(1)}:1 ${t('Readable')}` }
}))

const canSave = computed(() => !saving.value && label.value.trim().length > 0
  && sections.value.every((section) => section.ok))

function setColor(mode: ThemeMode, key: FieldKey, value: string): void {
  const rgb = parseHex(value)
  // A picker value is already #rrggbb; typed text is kept as typed until valid.
  draft[mode][key] = rgb && /^#[0-9a-f]{6}$/i.test(value.trim()) ? toHex(rgb) : value.trim()
}

function pickerValue(mode: ThemeMode, key: FieldKey): string {
  const rgb = parseHex(draft[mode][key])
  if (rgb) return toHex(rgb)
  return isInk(key) ? automaticInk(mode, key) : seed[mode][key]
}

/**
 * What the app shows for a kind without its own colour: the workspace accent
 * for links, body text for the rest. The accent on hand belongs to the showing
 * mode, so for the other side it is moved until it reads on that background.
 */
function automaticInk(mode: ThemeMode, key: FieldKey): string {
  const fg = pickerValue(mode, 'fg')
  if (key !== 'link') return fg
  const accent = parseHex(getComputedStyle(document.documentElement).getPropertyValue('--accent'))
  return accent ? readableOn(toHex(accent), fg, [pickerValue(mode, 'bg')]) : fg
}

/** The preview wears what would be painted: inks already moved to a readable shade. */
function previewStyle(mode: ThemeMode): Record<string, string> {
  const side = normalised(mode)
  const painted = side ? userPaletteTokens(side, mode) : null
  const style: Record<string, string> = {
    '--preview-bg': painted?.['--bg'] ?? pickerValue(mode, 'bg'),
    '--preview-fg': bodyText({ bg: pickerValue(mode, 'bg'), fg: pickerValue(mode, 'fg') }, contrast.value),
    fontFamily: BODY_FONT_OPTIONS.value.find((option) => option.value === font.value)!.fontFamily,
  }
  for (const role of INK_ROLES) style[`--preview-${role}`] = painted?.[`--ink-${role}`] ?? pickerValue(mode, role)
  return style
}

function onOpenChange(next: boolean): void {
  if (!next && saving.value) return
  emit('update:open', next)
}

async function persist(patch: Parameters<typeof save>[0]): Promise<void> {
  saving.value = true
  error.value = ''
  try {
    await save(patch)
    emit('update:open', false)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t('Could not save the theme.')
  } finally {
    saving.value = false
  }
}

function apply(): void {
  const dark = normalised('dark')
  const light = normalised('light')
  if (!canSave.value || !dark || !light) return
  const themes = settings.value.custom_themes
  const theme: UserTheme = {
    label: label.value.trim(),
    dark,
    light,
    ...(font.value === 'system' ? {} : { font: font.value }),
    ...(contrast.value === 'normal' ? {} : { contrast: contrast.value }),
  }
  const id = props.themeId ?? newUserThemeId(theme.label, themes)
  // Saving a theme also wears it: the person sees what they made.
  void persist({ custom_themes: { ...themes, [id]: theme }, color_theme: id })
}

function remove(): void {
  if (!props.themeId) return
  const rest = Object.fromEntries(Object.entries(settings.value.custom_themes)
    .filter(([id]) => id !== props.themeId))
  // The engine moves the colour theme back to the default when it was this one.
  void persist({ custom_themes: rest })
}
</script>

<style scoped src="./colorsDialog.css"></style>
