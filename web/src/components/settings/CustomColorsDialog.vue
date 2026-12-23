<template>
  <DialogRoot :open="open" modal @update:open="onOpenChange">
    <!-- Portalled: Settings sits inside a container-type pane, which would
         otherwise become the containing block of this fixed overlay. -->
    <DialogPortal>
      <DialogOverlay as-child>
        <div class="confirm-backdrop">
          <DialogContent class="confirm-card colors-card" aria-modal="true">
            <DialogTitle as="p" class="confirm-title">{{ t('Custom colours') }}</DialogTitle>
            <DialogDescription as="p" class="confirm-message">
              {{ t('Pick a background and text colour for each theme. Colours that are hard to read are refused.') }}
            </DialogDescription>
            <section v-for="section in sections" :key="section.mode" class="colors-section">
              <h3 class="colors-heading">{{ section.label }}</h3>
              <div v-for="field in FIELDS" :key="field.key" class="colors-row">
                <label class="colors-label" :for="`custom-${section.mode}-${field.key}`">{{ field.label }}</label>
                <input
                  class="colors-swatch"
                  type="color"
                  :aria-label="`${section.label} ${field.label.toLowerCase()} ${t('colour')}`"
                  :value="pickerValue(section.mode, field.key)"
                  @input="setColor(section.mode, field.key, ($event.target as HTMLInputElement).value)"
                >
                <input
                  :id="`custom-${section.mode}-${field.key}`"
                  class="colors-hex"
                  type="text"
                  inputmode="text"
                  spellcheck="false"
                  autocomplete="off"
                  :aria-label="`${section.label} ${field.label.toLowerCase()} hex`"
                  :value="draft[section.mode][field.key]"
                  @input="setColor(section.mode, field.key, ($event.target as HTMLInputElement).value)"
                >
              </div>
              <div class="colors-preview" :style="previewStyle(section.mode)" aria-hidden="true">
                {{ t('The quick brown fox') }}
              </div>
              <p
                class="colors-status"
                :class="{ 'hint--warn': !section.result.ok }"
                role="status"
              >
                <template v-if="section.result.ok">{{ section.result.ratio.toFixed(1) }}:1 {{ t('Readable') }}</template>
                <template v-else>{{ section.result.reason }}</template>
              </p>
            </section>
            <p v-if="error" class="action-result --error" role="alert">{{ error }}</p>
            <div class="confirm-actions">
              <button
                class="confirm-action confirm-action--cancel colors-reset"
                type="button"
                :disabled="saving"
                @click="reset"
              >
                {{ t('Reset') }}
              </button>
              <DialogClose as-child>
                <button class="confirm-action confirm-action--cancel" type="button">{{ t('Cancel') }}</button>
              </DialogClose>
              <button
                class="confirm-action confirm-action--primary"
                type="button"
                :disabled="!canApply"
                @click="apply"
              >
                {{ t('Apply') }}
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
import { DEFAULT_PAIRS } from '../../lib/appearance'
import { colorThemePair } from '../../lib/colorThemes'
import { checkCustomPair, parseHex, toHex, type ColorPair, type PairCheck, type ThemeMode } from '../../lib/contrast'
import { isLightTheme } from '../../lib/theme'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ 'update:open': [open: boolean] }>()

const FIELDS: { key: keyof ColorPair; label: string }[] = [
  { key: 'bg', get label() { return t('Background') } },
  { key: 'fg', get label() { return t('Text') } },
]
const MODES: { mode: ThemeMode; label: string }[] = [
  { mode: 'dark', get label() { return t('Dark theme') } },
  { mode: 'light', get label() { return t('Light theme') } },
]

const { settings, save } = useAppearanceSettings()
const draft = reactive<Record<ThemeMode, ColorPair>>({
  dark: { ...DEFAULT_PAIRS.dark },
  light: { ...DEFAULT_PAIRS.light },
})
// What each section started from; a section equal to its seed is untouched.
const seed = reactive<Record<ThemeMode, ColorPair>>({
  dark: { ...DEFAULT_PAIRS.dark },
  light: { ...DEFAULT_PAIRS.light },
})
const error = ref('')
const saving = ref(false)

function themeColor(name: '--bg' | '--fg', fallback: string): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  const rgb = parseHex(raw)
  return rgb ? toHex(rgb) : fallback
}

/** The saved pair, else the colours the theme shows now (or its defaults when not showing). */
function seedFor(mode: ThemeMode): ColorPair {
  const saved = settings.value.custom_colors?.[mode]
  if (saved) return { ...saved }
  const active: ThemeMode = isLightTheme.value ? 'light' : 'dark'
  const palette = colorThemePair(settings.value.color_theme, mode)
  if (mode !== active) return palette
  return {
    bg: themeColor('--bg', palette.bg),
    // Soft contrast dims the computed --fg; a custom pair starts from the theme's own text colour.
    fg: settings.value.text_contrast === 'soft'
      ? palette.fg
      : themeColor('--fg', palette.fg),
  }
}

watch(() => props.open, (open) => {
  if (!open) return
  error.value = ''
  for (const { mode } of MODES) {
    seed[mode] = seedFor(mode)
    draft[mode] = { ...seed[mode] }
  }
}, { immediate: true })

const sections = computed(() => MODES.map(({ mode, label }) => ({
  mode,
  label,
  result: checkCustomPair(draft[mode], t) as PairCheck,
})))

function edited(mode: ThemeMode): boolean {
  return draft[mode].bg !== seed[mode].bg || draft[mode].fg !== seed[mode].fg
}

const canApply = computed(() => {
  const touched = MODES.filter(({ mode }) => edited(mode))
  return !saving.value && touched.length > 0
    && touched.every(({ mode }) => checkCustomPair(draft[mode]).ok)
})

function setColor(mode: ThemeMode, key: keyof ColorPair, value: string): void {
  const rgb = parseHex(value)
  // A picker value is already #rrggbb; typed text is kept as typed until valid.
  draft[mode][key] = rgb && /^#[0-9a-f]{6}$/i.test(value.trim()) ? toHex(rgb) : value.trim()
}

function pickerValue(mode: ThemeMode, key: keyof ColorPair): string {
  const rgb = parseHex(draft[mode][key])
  return rgb ? toHex(rgb) : seed[mode][key]
}

function previewStyle(mode: ThemeMode): Record<string, string> {
  const bg = parseHex(draft[mode].bg)
  const fg = parseHex(draft[mode].fg)
  return {
    '--preview-bg': bg ? toHex(bg) : seed[mode].bg,
    '--preview-fg': fg ? toHex(fg) : seed[mode].fg,
  }
}

function onOpenChange(next: boolean): void {
  if (!next && saving.value) return
  emit('update:open', next)
}

async function persist(custom_colors: NonNullable<typeof settings.value.custom_colors>): Promise<void> {
  saving.value = true
  error.value = ''
  try {
    await save({ custom_colors })
    emit('update:open', false)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t('Could not save custom colours.')
  } finally {
    saving.value = false
  }
}

function apply(): void {
  if (!canApply.value) return
  const next = { ...settings.value.custom_colors }
  for (const { mode } of MODES) {
    if (!edited(mode)) continue
    // The normalised pair: a typed #fff is stored as #ffffff, which the engine requires.
    const result = checkCustomPair(draft[mode], t)
    if (result.ok) next[mode] = { bg: result.tokens['--bg'], fg: result.tokens['--fg'] }
  }
  void persist(next)
}

function reset(): void {
  void persist({})
}
</script>

<style scoped src="./colorsDialog.css"></style>
