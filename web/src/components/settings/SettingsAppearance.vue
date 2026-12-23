<template>
  <div id="colour-theme" class="setting-row setting-row--flush">
    <div class="routine-info">
      <span class="routine-name">{{ t('Colour theme') }}</span>
      <span class="routine-detail">{{ t('A named palette for the whole app, with its own colour for headings, links, code, projects and workspaces. Each one has a dark and a light side. Your own themes can also set the body font and text contrast.') }}</span>
    </div>
    <div class="settings-control colour-theme-control">
      <SettingsRadioGroup
        variant="palette"
        :label="t('Colour theme')"
        :options="COLOR_THEME_OPTIONS"
        :model-value="desired ?? settings.color_theme"
        @update:model-value="chooseTheme"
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
  <div class="type-sample">
    <span class="routine-detail">{{ t('Preview') }}</span>
    <p>{{ t('What should Ciaobot help with?') }}</p>
  </div>
  <ThemeEditorDialog v-model:open="editorOpen" :theme-id="editorTheme" :base="settings.color_theme" />
  <p v-if="error" class="action-result" role="alert">{{ error }}</p>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, ref } from 'vue'
import { useAppearanceSettings } from '../../composables/useAppearanceSettings'
import SettingsRadioGroup from './SettingsRadioGroup.vue'
import { isLightTheme } from '../../lib/theme'
import type { ColorPair } from '../../lib/contrast'
import { COLOR_THEMES, USER_THEMES_MAX, colorThemePair } from '../../lib/colorThemes'
import ThemeEditorDialog from './ThemeEditorDialog.vue'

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

onMounted(() => {
  void load().catch(() => { error.value = t('Could not load appearance settings.') })
})

/**
 * The latest pick is shown at once and saved when no save is in flight, so the
 * user's last choice wins over one made while an earlier save was pending.
 */
const pending = ref(false)
const desired = ref<string | null>(null)
async function chooseTheme(id: string) {
  desired.value = id
  if (pending.value) return
  pending.value = true
  error.value = ''
  try {
    while (desired.value !== null && desired.value !== settings.value.color_theme) {
      await save({ color_theme: desired.value })
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t('Could not save appearance settings.')
  } finally {
    desired.value = null
    pending.value = false
  }
}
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

