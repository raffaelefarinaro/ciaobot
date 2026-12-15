<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'

import type { ModelSection } from '../lib/modelSections'

/**
 * The composer's model chip and its picker, shared by Home and the chat
 * composer. The host supplies the catalogue and the choice; this owns the
 * chip, opening/closing, lazy loading of `ModelSelector` (so Home does not
 * download it until the first open), focus restoration and the refresh
 * control.
 */
interface Props {
  sections: ModelSection[]
  modelValue?: string
  activeModels?: string[]
  activeSection?: string
  filterSection?: string
  providerLabel?: string
  modelLabel?: string
  thinkingLabel?: string
  loadingLabel?: string
  ariaLabel?: string
  placeholder?: string
  labelledBy?: string
  describedBy?: string
  refreshable?: boolean
  refreshing?: boolean
  /** Restore focus to the chip when the picker closes with Escape or its close button. */
  returnFocus?: boolean
  /**
   * Changes when the surrounding workspace/chat changes. Closes an open picker
   * and returns focus to the chip if the picker held it.
   */
  resetKey?: string | number
  /** Load the selector module at mount (chat) instead of on the first open (Home). */
  eager?: boolean
  open?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  modelValue: '',
  activeModels: () => [],
  activeSection: '',
  filterSection: '',
  providerLabel: '',
  modelLabel: '',
  thinkingLabel: '',
  loadingLabel: 'Loading model…',
  ariaLabel: '',
  placeholder: 'Model',
  labelledBy: '',
  describedBy: '',
  refreshable: true,
  refreshing: false,
  returnFocus: true,
  resetKey: undefined,
  eager: false,
  open: false,
})

const emit = defineEmits<{
  'update:open': [value: boolean]
  select: [value: string | string[], sectionKey: string]
  close: [reason: 'escape' | 'other' | 'close']
  refresh: []
  'load-error': []
}>()

// Kept locally so opening/closing takes effect in the same tick; the bound
// prop still controls it when the host opens or closes the picker itself.
const open = ref(props.open)
function setOpen(value: boolean): void {
  if (open.value === value) return
  open.value = value
  emit('update:open', value)
}
watch(() => props.open, (value) => {
  if (value !== open.value) open.value = value
})

type SelectorComponent = (typeof import('./ModelSelector.vue'))['default']

const rootRef = shallowRef<HTMLElement | null>(null)
const triggerRef = shallowRef<HTMLButtonElement | null>(null)
const selectorComponent = shallowRef<SelectorComponent | null>(null)
let selectorLoad: Promise<void> | null = null
/** The resetKey in force when this open began; fences a selection from a stale picker. */
let openContextKey: string | number | undefined

const title = computed(() => {
  const parts = [props.providerLabel, props.modelLabel, props.thinkingLabel].filter(Boolean)
  return parts.length ? parts.join(' · ') : props.loadingLabel
})
const accessibleLabel = computed(() => props.ariaLabel || title.value)
const pendingOpen = computed(() => open.value && selectorComponent.value === null)

function loadSelector(): void {
  if (selectorComponent.value || selectorLoad) return
  selectorLoad = import('./ModelSelector.vue').then((module) => {
    selectorComponent.value = module.default
  }).catch(() => {
    selectorLoad = null
    if (open.value) setOpen(false)
    emit('load-error')
  })
}

let pickerGeneration = 0
watch(open, () => { pickerGeneration += 1 }, { flush: 'sync' })

watch(open, (value) => {
  if (!value) return
  openContextKey = props.resetKey
  loadSelector()
}, { flush: 'sync', immediate: true })

function toggle(): void {
  if (open.value) {
    setOpen(false)
    return
  }
  setOpen(true)
}

function closeFromTrigger(reason: 'escape' | 'other' | 'close'): void {
  const focusedAtClose = document.activeElement
  const closingRoot = rootRef.value
  const closingPopover = closingRoot?.querySelector('.model-selector__popover') ?? null
  const focusWasInClosingPicker = !!focusedAtClose
    && (!!closingRoot?.contains(focusedAtClose) || !!closingPopover?.contains(focusedAtClose))
  const generation = pickerGeneration
  setOpen(false)
  emit('close', reason)
  if (!props.returnFocus || (reason !== 'escape' && reason !== 'close')) return
  void nextTick(() => {
    const active = document.activeElement
    const focusStillBelongsToPicker = (focusWasInClosingPicker && active === focusedAtClose)
      || (!!active && !!closingRoot?.contains(active))
      || (!!active && !!closingPopover?.contains(active))
    const focusWasLost = !active || active === document.body
    if (pickerGeneration === generation + 1
      && (focusStillBelongsToPicker || focusWasLost)
      && triggerRef.value?.isConnected
      && !triggerRef.value.disabled) triggerRef.value.focus()
  })
}

function onSelectorClose(reason: 'escape' | 'other' | 'close'): void {
  closeFromTrigger(reason)
}

function onSelect(value: string | string[], sectionKey: string): void {
  if (!open.value) return
  if (openContextKey !== props.resetKey) return
  emit('select', value, sectionKey)
}

watch(() => props.resetKey, (next) => {
  if (!open.value) return
  const focused = document.activeElement
  const popover = rootRef.value?.querySelector('.model-selector__popover') ?? null
  const restore = !!focused && !!popover?.contains(focused)
  setOpen(false)
  if (!restore) return
  void nextTick(() => {
    if (next === props.resetKey && triggerRef.value?.isConnected && !triggerRef.value.disabled
      && (document.activeElement === document.body || document.activeElement === focused)) {
      triggerRef.value.focus()
    }
  })
}, { flush: 'sync' })

// Until the lazy selector module arrives it cannot handle Escape or dismiss an
// outside press itself, so a pending open is cancelled here. A late download
// then never mounts and never steals focus.
function dismissPendingOpen(event: Event): void {
  if (!pendingOpen.value) return
  if (event instanceof KeyboardEvent) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
  } else if (event.target instanceof Node && triggerRef.value?.contains(event.target)) {
    return
  }
  setOpen(false)
}

watch(pendingOpen, (pending) => {
  if (pending) {
    document.addEventListener('keydown', dismissPendingOpen, true)
    document.addEventListener('pointerdown', dismissPendingOpen, true)
    document.addEventListener('focusin', dismissPendingOpen, true)
    return
  }
  document.removeEventListener('keydown', dismissPendingOpen, true)
  document.removeEventListener('pointerdown', dismissPendingOpen, true)
  document.removeEventListener('focusin', dismissPendingOpen, true)
}, { flush: 'sync' })

onMounted(() => {
  if (props.eager) loadSelector()
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', dismissPendingOpen, true)
  document.removeEventListener('pointerdown', dismissPendingOpen, true)
  document.removeEventListener('focusin', dismissPendingOpen, true)
})

defineExpose({
  toggle,
  openPicker: () => { setOpen(true) },
  closePicker: () => { setOpen(false) },
})
</script>

<template>
  <div ref="rootRef" class="model-picker-wrap composer-model">
    <button
      ref="triggerRef"
      type="button"
      class="model-picker-summary composer-chip"
      :class="{ 'composer-chip--named': !!modelLabel }"
      :title="title"
      :aria-label="accessibleLabel"
      aria-haspopup="listbox"
      :aria-expanded="open"
      @click.stop="toggle"
    >
      <span class="composer-model-dot" aria-hidden="true"></span>
      <span v-if="providerLabel" class="composer-chip-provider">{{ providerLabel }}</span>
      <template v-if="modelLabel || thinkingLabel">
        <span v-if="providerLabel" class="composer-chip-sep"> · </span>
        <span class="composer-chip-label">{{ modelLabel }}<template v-if="thinkingLabel">{{ modelLabel ? ' · ' : '' }}{{ thinkingLabel }}</template></span>
      </template>
      <span v-else-if="!providerLabel" class="composer-chip-label">{{ loadingLabel }}</span>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 9 5 5 5-5" /></svg>
    </button>
    <component
      :is="selectorComponent"
      v-if="open && selectorComponent"
      triggerless
      mobile-sheet
      :model-value="modelValue"
      :active-models="activeModels"
      :active-section="activeSection"
      :sections="sections"
      :filter-section="filterSection"
      :placeholder="placeholder"
      placement="top-start"
      :labelled-by="labelledBy"
      :described-by="describedBy"
      :refreshable="refreshable"
      :refreshing="refreshing"
      @select="onSelect"
      @close="onSelectorClose"
      @refresh="emit('refresh')"
    >
      <template v-if="$slots.header" #header><slot name="header" /></template>
      <template v-if="$slots.footer" #footer><slot name="footer" /></template>
    </component>
  </div>
</template>

<style scoped>
.model-picker-wrap {
  position: relative;
  min-width: 0;
}
</style>
