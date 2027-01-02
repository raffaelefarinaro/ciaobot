<script setup lang="ts">
import { t } from '../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'

import marks from './providerMarks.svg?no-inline'
import type { ModelSection } from '../lib/modelSections'

/**
 * The composer's model chip and its picker, shared by Home and the chat
 * composer. The host supplies the catalogue and the choice; this owns the
 * chip, opening/closing, lazy loading of `ModelSelector` (so Home does not
 * download it until the first open), focus restoration and the refresh
 * control.
 */
interface Props {
  disabled?: boolean
  sections: ModelSection[]
  modelValue: string
  activeModels: string[]
  provider: string
  providerLabel: string
  modelLabel: string
  thinkingLabel?: string
  filterSection?: string
  ariaLabel?: string
  labelledBy?: string
  describedBy?: string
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
  /** Also draw the logo before the model has a name, hidden until the host shows it. */
  logoWhileLoading?: boolean
  open?: boolean
}

const props = withDefaults(defineProps<Props>(), { returnFocus: true })

const emit = defineEmits<{
  'update:open': [value: boolean]
  select: [value: string | string[], sectionKey: string]
  refresh: []
  'load-error': []
}>()

// Kept locally so opening/closing takes effect in the same tick; the bound
// prop still controls it when the host opens or closes the picker itself.
const open = ref(props.open ?? false)
function setOpen(value: boolean): void {
  open.value = value
  emit('update:open', value)
}
watch(() => props.open, (value) => { open.value = value ?? false })

const rootRef = shallowRef<HTMLElement | null>(null)
const triggerRef = shallowRef<HTMLButtonElement | null>(null)
const selectorComponent = shallowRef<(typeof import('./ModelSelector.vue'))['default'] | null>(null)
let selectorLoad: Promise<void> | null = null

const title = computed(() => {
  const parts = [props.providerLabel, props.modelLabel, props.thinkingLabel].filter(Boolean)
  return parts.length ? parts.join(' · ') : t('Loading model…')
})
const hasLogo = computed(() => ['claude', 'opencode', 'codex', 'agy'].includes(props.provider))
const label = computed(() => [props.modelLabel, props.thinkingLabel].filter(Boolean).join(' · '))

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
  if (value) loadSelector()
}, { flush: 'sync', immediate: true })

function toggle(): void {
  if (open.value) {
    setOpen(false)
    return
  }
  setOpen(true)
}

function onSelectorClose(reason: 'escape' | 'other' | 'close'): void {
  const focusedAtClose = document.activeElement
  const closingRoot = rootRef.value
  const focusWasInClosingPicker = !!focusedAtClose && !!closingRoot?.contains(focusedAtClose)
  const generation = pickerGeneration
  setOpen(false)
  if (!props.returnFocus || (reason !== 'escape' && reason !== 'close')) return
  void nextTick(() => {
    const active = document.activeElement
    const focusStillBelongsToPicker = (focusWasInClosingPicker && active === focusedAtClose)
      || (!!active && !!closingRoot?.contains(active))
    const focusWasLost = !active || active === document.body
    if (pickerGeneration === generation + 1
      && (focusStillBelongsToPicker || focusWasLost)
      && triggerRef.value?.isConnected
      && !triggerRef.value.disabled) triggerRef.value.focus()
  })
}

function onSelect(value: string | string[], sectionKey: string): void {
  if (!open.value) return
  emit('select', value, sectionKey)
}

watch(() => props.resetKey, (next) => {
  if (!open.value) return
  const focused = document.activeElement
  const restore = !!focused && !!rootRef.value?.contains(focused)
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
  if (!open.value || selectorComponent.value) return
  if (event instanceof KeyboardEvent) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
  } else if (event.target instanceof Node && triggerRef.value?.contains(event.target)) {
    return
  }
  setOpen(false)
}

onMounted(() => {
  if (props.eager) loadSelector()
  document.addEventListener('keydown', dismissPendingOpen, true)
  document.addEventListener('pointerdown', dismissPendingOpen, true)
  document.addEventListener('focusin', dismissPendingOpen, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', dismissPendingOpen, true)
  document.removeEventListener('pointerdown', dismissPendingOpen, true)
  document.removeEventListener('focusin', dismissPendingOpen, true)
})
</script>

<template>
  <div ref="rootRef" class="model-picker-wrap composer-model">
    <button
      ref="triggerRef"
      :disabled="disabled"
      type="button"
      class="model-picker-summary composer-chip"
      :class="{ 'composer-chip--named': !!modelLabel }"
      :title="title"
      :aria-label="ariaLabel || title"
      aria-haspopup="listbox"
      :aria-expanded="open"
      @click.stop="toggle"
    >
      <slot name="compact" />
      <svg v-if="hasLogo && (modelLabel || logoWhileLoading)"
        class="composer-provider-mark" :class="{ 'composer-provider-mark--pending': !modelLabel }" :data-provider="provider" width="16" height="16"
        viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-hidden="true">
        <use :href="`${marks}#${provider}`" />
      </svg>
      <span v-if="providerLabel && !(hasLogo && modelLabel)" class="composer-chip-provider">{{ providerLabel }}</span>
      <span v-if="label || !providerLabel" class="composer-chip-label">{{ label || t('Loading model…') }}</span>
      <svg class="composer-chip-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 9 5 5 5-5" /></svg>
    </button>
    <Transition name="picker" @before-leave="el => el.setAttribute('inert', '')">
    <div v-if="open && selectorComponent" class="picker-layer">
    <component
      :is="selectorComponent"
      triggerless
      mobile-sheet
      :model-value="modelValue"
      :active-models="activeModels"
      :sections="sections"
      :filter-section="filterSection"
      :placeholder="t('Model')"
      placement="top-start"
      :labelled-by="labelledBy"
      :described-by="describedBy"
      refreshable
      :refreshing="refreshing"
      @select="onSelect"
      @close="onSelectorClose"
      @refresh="emit('refresh')"
    >
      <template v-if="$slots.header" #header><slot name="header" /></template>
      <template v-if="$slots.footer" #footer><slot name="footer" /></template>
    </component>
    </div>
    </Transition>
  </div>
</template>

<style scoped>
.model-picker-wrap {
  position: relative;
  min-width: 0;
}
.picker-layer { position: absolute; inset: 0; pointer-events: none; }
.composer-provider-mark--pending { display: none; }
</style>
