<template>
  <div id="colour-theme" class="setting-row setting-row--flush">
    <div class="routine-info">
      <span class="routine-name">{{ t('Colour theme') }}</span>
      <span class="routine-detail">{{ t('A named palette for the whole app, with its own colour for headings, links, code, projects and workspaces. Each one has a dark and a light side.') }}</span>
    </div>
    <div class="settings-control colour-theme-control">
      <SettingsRadioGroup
        variant="palette"
        :label="t('Colour theme')"
        :options="COLOR_THEME_OPTIONS"
        :model-value="colorTheme.desired.value ?? settings.color_theme"
        @update:model-value="colorTheme.choose"
      />
      <div class="colour-theme-actions">
        <button class="btn-small" type="button" :disabled="atThemeLimit" @click="openEditor(null)">{{ t('New theme…') }}</button>
        <button v-if="ownThemeSelected" class="btn-small" type="button" @click="openEditor(settings.color_theme)">
          {{ t('Edit theme…') }}
        </button>
        <span class="routine-detail">
          {{ atThemeLimit
            ? t('Ciaobot keeps up to {n} of your own themes. Delete one to add another.').replace('{n}', String(USER_THEMES_MAX))
            : t('A new theme starts as a copy of the selected one.') }}
        </span>
      </div>
    </div>
  </div>
  <div id="text-contrast" class="setting-row setting-row--inline">
    <div class="routine-info">
      <span class="routine-name">{{ t('Text contrast') }}</span>
      <span class="routine-detail">{{ t('Soft makes body text a little dimmer so it glows less on dark backgrounds.') }}</span>
    </div>
    <div class="settings-control">
      <SettingsRadioGroup
        :label="t('Text contrast')"
        :options="TEXT_CONTRAST_OPTIONS"
        :model-value="textContrast.desired.value ?? settings.text_contrast"
        @update:model-value="textContrast.choose"
      />
    </div>
  </div>
  <div id="body-font" class="setting-row setting-row--inline">
    <div class="routine-info">
      <span class="routine-name">{{ t('Body font') }}</span>
      <span class="routine-detail">{{ t('Applies to chat text and menus. Code stays monospace.') }}</span>
    </div>
    <div class="settings-control">
      <SettingsRadioGroup
        :label="t('Body font')"
        :options="BODY_FONT_OPTIONS"
        :model-value="bodyFont.desired.value ?? settings.body_font"
        @update:model-value="bodyFont.choose"
      />
    </div>
  </div>
  <div id="custom-colours" class="setting-row setting-row--inline">
    <div class="routine-info">
      <span class="routine-name">{{ t('Custom colours') }}</span>
      <span class="routine-detail">{{ customColorsDetail }}</span>
    </div>
    <div class="settings-control custom-colors-actions">
      <button class="btn-small" type="button" @click="customOpen = true">{{ t('Customise…') }}</button>
      <button
        v-if="hasCustomColors"
        class="btn-small"
        type="button"
        :disabled="resetting"
        @click="resetCustomColors"
      >
        {{ t('Reset') }}
      </button>
    </div>
  </div>
  <p v-if="themeHidden" class="hint">
    {{ t('Your custom colours replace the colour theme while they are on.') }}
  </p>
  <p v-if="softIgnored" class="hint">
    {{ t('Soft text contrast has no effect while custom colours are on for this theme.') }}
  </p>
  <div class="type-sample">
    <span class="routine-detail">{{ t('Preview') }}</span>
    <p>{{ t('What should Ciaobot help with?') }}</p>
  </div>
  <CustomColorsDialog v-model:open="customOpen" />
  <ThemeEditorDialog v-model:open="editorOpen" :theme-id="editorTheme" :base="settings.color_theme" />
  <p v-if="error" class="action-result" role="alert">{{ error }}</p>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, ref } from 'vue'
import { useAppearanceSettings } from '../../composables/useAppearanceSettings'
import CustomColorsDialog from './CustomColorsDialog.vue'
import SettingsRadioGroup from './SettingsRadioGroup.vue'
import { isLightTheme } from '../../lib/theme'
import { checkCustomPair, type ColorPair } from '../../lib/contrast'
import { COLOR_THEMES, DEFAULT_COLOR_THEME, USER_THEMES_MAX, colorThemePair } from '../../lib/colorThemes'
import ThemeEditorDialog from './ThemeEditorDialog.vue'
import type { AppearancePayload, BodyFont, TextContrast } from '../../lib/appearance'

const TEXT_CONTRAST_OPTIONS = computed<{ value: TextContrast; label: string }[]>(() => [
  { value: 'normal', label: t('Normal') },
  { value: 'soft', label: t('Soft') },
])
// Each option is drawn in its own face so the choice is visible before it is made.
const BODY_FONT_OPTIONS = computed<{ value: BodyFont; label: string; fontFamily: string }[]>(() => [
  { value: 'system', label: t('System'), fontFamily: 'var(--font-sans)' },
  { value: 'serif', label: t('Serif'), fontFamily: 'var(--font-serif)' },
  { value: 'mono', label: t('Mono'), fontFamily: 'var(--font-mono)' },
])

const { settings, load, save } = useAppearanceSettings()

// The built-in themes, then the person's own. Each palette is drawn in the
// mode that is showing, so the row previews the pick.
const COLOR_THEME_OPTIONS = computed<{ value: string; label: string; preview: ColorPair[] }[]>(() => {
  const own = settings.value.custom_themes
  const mode = isLightTheme.value ? 'light' : 'dark'
  return [
    ...COLOR_THEMES.map((theme) => ({ value: theme.id, label: theme.label })),
    ...Object.entries(own).map(([id, theme]) => ({ value: id, label: theme.label })),
  ].map((option) => ({ ...option, preview: [colorThemePair(option.value, mode, own)] }))
})
const ownThemeSelected = computed(() => Object.hasOwn(settings.value.custom_themes, settings.value.color_theme))
const atThemeLimit = computed(() => Object.keys(settings.value.custom_themes).length >= USER_THEMES_MAX)
const editorOpen = ref(false)
/** The theme the editor has open; `null` for a new one. */
const editorTheme = ref<string | null>(null)
function openEditor(id: string | null) {
  editorTheme.value = id
  editorOpen.value = true
}
const error = ref('')

const customOpen = ref(false)
const resetting = ref(false)
// Only a pair that passes the readability check is painted, so only that counts.
function paintedPair(mode: 'dark' | 'light'): boolean {
  const pair = settings.value.custom_colors?.[mode]
  return !!pair && checkCustomPair(pair).ok
}
const customModes = computed(() => (['dark', 'light'] as const).filter(paintedPair))
const hasCustomColors = computed(() => customModes.value.length > 0)
const customColorsDetail = computed(() => {
  if (customModes.value.length === 2) return t('Using your own colours for both themes.')
  if (customModes.value[0] === 'dark') return t('Using your own colours for the dark theme.')
  if (customModes.value[0] === 'light') return t('Using your own colours for the light theme.')
  return t('Choose your own background and text colours.')
})
const themeHidden = computed(() => settings.value.color_theme !== DEFAULT_COLOR_THEME
  && paintedPair(isLightTheme.value ? 'light' : 'dark'))
const softIgnored = computed(() => settings.value.text_contrast === 'soft'
  && paintedPair(isLightTheme.value ? 'light' : 'dark'))

async function resetCustomColors() {
  resetting.value = true
  error.value = ''
  try {
    await save({ custom_colors: {} })
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t('Could not save appearance settings.')
  } finally {
    resetting.value = false
  }
}

onMounted(() => {
  void load().catch(() => { error.value = t('Could not load appearance settings.') })
})

/**
 * One choice of the page. The latest pick is shown at once and saved when no
 * save of this control is in flight, so the user's last choice wins over one
 * made while an earlier save was pending.
 */
function useChoice<K extends 'text_contrast' | 'body_font' | 'color_theme'>(key: K) {
  const pending = ref(false)
  const desired = ref<AppearancePayload[K] | null>(null)

  async function choose(value: AppearancePayload[K]) {
    desired.value = value
    if (pending.value) return
    pending.value = true
    error.value = ''
    try {
      while (desired.value !== null && desired.value !== settings.value[key]) {
        await save({ [key]: desired.value } as Partial<AppearancePayload>)
      }
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : t('Could not save appearance settings.')
    } finally {
      desired.value = null
      pending.value = false
    }
  }
  return { desired, choose }
}

const textContrast = useChoice('text_contrast')
const bodyFont = useChoice('body_font')
const colorTheme = useChoice('color_theme')
</script>

<style scoped>
.colour-theme-control { width: 100%; min-width: 0; }
.colour-theme-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.type-sample {
  background: var(--bg2);
  color: var(--fg);
  padding: 16px;
  border-radius: var(--radius);
  font: var(--text-base)/1.5 var(--font);
}
.type-sample p { margin: 6px 0 0; }
</style>

