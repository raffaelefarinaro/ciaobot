<template>
  <section class="card keyboard-settings" aria-labelledby="keyboard-shortcuts-title">
    <SettingsMacDevice v-if="isDesktopClient()" shortcut-only />
    <div class="settings-card-header">
      <h2 id="keyboard-shortcuts-title" class="section-title">{{ t('Keyboard shortcuts') }}</h2>
    </div>
    <h3 class="send-heading">{{ t('Sending messages') }}</h3>
    <label class="shortcut-send-setting">
      <span>
        <span class="shortcut-setting-name">{{ t('Send a message with') }}</span>
        <span class="hint">{{ t('On touch keyboards, Enter always inserts a new line.') }}</span>
      </span>
      <select :value="settings.keyboard_send_mode" :disabled="pending || !!captureId" @change="setSendMode">
        <option value="modifier">{{ modifier }} + Enter</option>
        <option value="enter">Enter</option>
      </select>
    </label>
    <p class="hint">
      {{ t('{key} inserts a new line on a physical keyboard. To save a comment or file edit, use {modifier} + Enter.')
        .replace('{key}', settings.keyboard_send_mode === 'enter' ? 'Shift + Enter' : 'Enter')
        .replace('{modifier}', modifier) }}
    </p>
    <div class="shortcut-send-setting shortcut-heading">
      <div>
        <h3>{{ t('Shortcut bindings') }}</h3>
        <p class="hint">{{ t('Expand a group to see its shortcuts. The Mac app uses Command; browsers keep their own keys.') }}</p>
      </div>
      <label>{{ t('Show keys for') }}
        <select v-model="platform" :disabled="!!captureId">
          <option value="mac-app">{{ t('Mac app') }}</option>
          <option value="mac">{{ t('Mac browser') }}</option>
          <option value="pc">Windows / Linux</option>
        </select>
      </label>
    </div>
    <details v-for="group in shortcutGroups" :key="group.title" :open="group.title === 'Chats'" class="shortcut-disclosure" @toggle="onGroupToggle($event, group.ids)">
      <summary>
        <span>{{ t(group.title) }} <small>{{ group.ids.length }}</small></span>
        <span class="hint">{{ t(group.detail) }}</span>
      </summary>
      <div class="shortcut-setting-list">
        <div v-for="id in group.ids" :key="id" :id="`shortcut-${id}`" class="shortcut-setting-row">
          <span class="shortcut-setting-name">{{ shortcutLabel(id) }}</span>
          <kbd aria-live="polite">{{ captureId === id ? t('Press a shortcut…') : displayBinding(effectiveBinding(settings, id, previewProfile), platform !== 'pc') }}</kbd>
          <div class="shortcut-actions">
            <button class="btn-small" type="button" :disabled="pending || (!!captureId && captureId !== id)"
              :aria-label="`${captureId === id ? t('Cancel') : t('Change')}: ${shortcutLabel(id)}`"
              @click="changeBinding(id)" @blur="cancelCapture(id)">
              {{ captureId === id ? t('Cancel') : t('Change') }}
            </button>
            <button class="btn-small" type="button" :disabled="pending || !!captureId"
              :aria-label="`${settings.keyboard_shortcuts[id] === 'disabled' ? t('Enable') : t('Turn off')}: ${shortcutLabel(id)}`"
              @click="toggleBinding(id)">{{ settings.keyboard_shortcuts[id] === 'disabled' ? t('Enable') : t('Turn off') }}</button>
            <button class="btn-small" type="button" :disabled="pending || !!captureId || settings.keyboard_shortcuts[id] === undefined"
              :aria-label="`${t('Reset')}: ${shortcutLabel(id)}`" @click="resetBinding(id)">{{ t('Reset') }}</button>
          </div>
          <p v-if="platform !== 'pc' && replacesTypedKey(settings, id)" class="hint shortcut-typing-note">{{ t('Also works while you type, replacing what this key normally does in a text field.') }}</p>
        </div>
      </div>
    </details>
    <p class="hint shortcut-note">{{ t('Shortcuts already owned by the browser stay with the browser.') }}</p>
    <button class="btn-small shortcut-note" type="button" :disabled="pending || !!captureId" @click="restoreDefaults">{{ t('Restore all defaults') }}</button>
    <p v-if="captureError || error" class="action-result" role="alert">{{ captureError || error }}</p>
  </section>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useKeyboardSettings } from '../../composables/useKeyboardSettings'
import { bindingFromEvent, currentShortcutProfile, DEFAULT_SHORTCUTS, displayBinding, effectiveBinding, isMacAppProfile, replacesTypedKey, SHORTCUT_LABELS, type KeyboardSettings, type ShortcutId, type ShortcutProfile } from '../../lib/keyboardShortcuts'
import SettingsMacDevice from './SettingsMacDevice.vue'
import { isDesktopClient } from '../../lib/pwaPlatform'

const shortcutIds = Object.keys(DEFAULT_SHORTCUTS) as ShortcutId[]
function shortcutLabel(id: ShortcutId): string {
  return id.startsWith('workspace')
    ? t('Switch to workspace {number}').replace('{number}', id.slice('workspace'.length))
    : t(SHORTCUT_LABELS[id])
}
const shortcutGroups: { title: string; detail: string; ids: ShortcutId[] }[] = [
  { title: 'Chats', detail: 'Start, move between and close chats.', ids: ['quickActions', 'newChat', 'archiveChat', 'modelPicker', 'closeChat', 'previousChat', 'nextChat', 'recentChats'] },
  { title: 'Sidebar and text size', detail: 'Show the sidebar and adjust the text.', ids: ['toggleSidebar', 'fontIncrease', 'fontDecrease'] },
  { title: 'Side-by-side chats', detail: 'Open two chats and move focus between them.', ids: ['splitChat', 'focusPaneLeft', 'focusPaneRight'] },
  { title: 'Workspaces', detail: 'Number shortcuts follow the workspace order in the sidebar.', ids: shortcutIds.filter(id => id.startsWith('workspace')) },
]
const { settings, load, save } = useKeyboardSettings()
const shortcutProfile = currentShortcutProfile()
const nativeMac = isMacAppProfile(shortcutProfile)
const platform = ref(nativeMac ? 'mac-app' : shortcutProfile === 'apple-browser' ? 'mac' : 'pc')
const previewProfile = computed<ShortcutProfile>(() =>
  platform.value === 'mac-app' ? (nativeMac ? shortcutProfile : 'mac-app') : platform.value === 'mac' ? 'apple-browser' : 'browser')
const modifier = computed(() => platform.value === 'pc' ? 'Ctrl' : '⌘')
const pending = ref(false)
const error = ref('')
const captureError = ref('')
const captureId = ref<ShortcutId | null>(null)

onMounted(() => { void load().catch(() => { error.value = t('Could not load keyboard settings.') }) })
onMounted(() => window.addEventListener('keydown', onCaptureKeydown, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onCaptureKeydown, true))

function changeBinding(id: ShortcutId): void {
  captureId.value = captureId.value === id ? null : id
  captureError.value = ''
}

function cancelCapture(id: ShortcutId): void {
  if (captureId.value === id) changeBinding(id)
}

function onGroupToggle(event: Event, ids: ShortcutId[]): void {
  if (!(event.target as HTMLDetailsElement).open && captureId.value && ids.includes(captureId.value)) {
    changeBinding(captureId.value)
  }
}

function onCaptureKeydown(event: KeyboardEvent): void {
  if (!captureId.value || event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph')) return
  if (event.key === 'Tab' && !(event.metaKey || event.ctrlKey || event.altKey)) {
    changeBinding(captureId.value)
    return
  }
  event.preventDefault()
  event.stopImmediatePropagation()
  if (event.key === 'Escape' && !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)) {
    captureId.value = null
    captureError.value = ''
    return
  }
  const binding = bindingFromEvent(event, captureId.value.startsWith('workspace'), shortcutProfile)
  if (!binding) return
  const conflict = shortcutIds.find(id => id !== captureId.value && effectiveBinding(settings.value, id, shortcutProfile) === binding)
  if (conflict) {
    captureError.value = t('That shortcut is already assigned to {action}. Choose another key.').replace('{action}', () => shortcutLabel(conflict))
    return
  }
  void setBinding(captureId.value, binding)
  captureId.value = null
  captureError.value = ''
}

async function update(patch: Partial<KeyboardSettings>): Promise<void> {
  pending.value = true
  error.value = ''
  try { await save(patch) } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t('Could not save keyboard settings.')
  } finally { pending.value = false }
}

function setBinding(id: ShortcutId, binding: string): Promise<void> {
  return update({ keyboard_shortcuts: { ...settings.value.keyboard_shortcuts, [id]: binding } })
}

function resetBinding(id: ShortcutId): Promise<void> {
  const next = { ...settings.value.keyboard_shortcuts }
  delete next[id]
  return update({ keyboard_shortcuts: next })
}

function toggleBinding(id: ShortcutId): Promise<void> {
  return settings.value.keyboard_shortcuts[id] === 'disabled' ? resetBinding(id) : setBinding(id, 'disabled')
}

async function setSendMode(event: Event): Promise<void> {
  const select = event.target as HTMLSelectElement
  const mode = select.value
  if (mode === 'modifier' || mode === 'enter') await update({ keyboard_send_mode: mode })
  select.value = settings.value.keyboard_send_mode
}

function restoreDefaults(): Promise<void> {
  return update({ keyboard_shortcuts: {}, keyboard_send_mode: 'modifier' })
}
</script>


<style scoped>
.keyboard-settings { max-width: 48rem; }
.keyboard-settings h1 { margin: 0; font-size: calc(24px * var(--font-scale)); letter-spacing: -0.025em; }
.send-heading { padding-bottom: var(--space-2); border-bottom: 1px solid var(--border); }
.shortcut-disclosure { border-top: 1px solid var(--border); }
.shortcut-disclosure[open] > summary > span:first-child { color: var(--accent); }
.shortcut-disclosure > summary { min-height: var(--touch); padding: var(--space-3) 0; font-size: var(--text-sm); font-weight: 600; cursor: pointer; }
.shortcut-disclosure > summary .hint { display: block; margin-top: var(--space-1); font-weight: 400; }
.shortcut-disclosure small { margin-inline-start: var(--space-2); color: var(--fg3); }
.shortcut-setting-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-2) 0; border-top: 1px solid var(--border); }
.shortcut-setting-row .shortcut-setting-name { flex: 1 1 12rem; }
.shortcut-setting-row kbd { padding: 2px var(--space-2); color: var(--fg); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--bg-elev); }
.shortcut-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.shortcut-typing-note { flex-basis: 100%; margin: 0; }
.shortcut-setting-name { font-size: var(--text-sm); }
.shortcut-send-setting { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-4); padding: var(--space-3) 0; }
.shortcut-send-setting > span, .shortcut-heading label { display: grid; gap: var(--space-1); }
.shortcut-send-setting select { min-height: var(--touch); max-width: 100%; }
.shortcut-heading { margin-top: var(--space-3); }
.shortcut-note { margin-top: var(--space-3); }
button.shortcut-note { align-self: flex-start; }
</style>
