<template>
  <DialogRoot
    :open="request !== null"
    modal
    @update:open="onOpenChange"
  >
    <Transition name="question" @before-leave="el => el.setAttribute('inert', '')">
    <DialogOverlay v-if="request" force-mount as-child>
      <div class="confirm-backdrop" @click.self="cancel">
        <DialogContent
          class="confirm-card"
          aria-modal="true"
          @open-auto-focus="onOpenAutoFocus"
          @escape-key-down="onEscapeKeyDown"
        >
          <DialogTitle as="p" class="confirm-title">
            {{ t(request?.title ?? '') }}
          </DialogTitle>
          <DialogDescription as="p" class="confirm-message">
            {{ request?.message }}
          </DialogDescription>
          <DecisionReason
            v-if="request?.withReason"
            id-prefix="confirm"
            v-model="reasonText"
            @recording="recordingReason = $event"
          />
          <div class="confirm-actions">
            <DialogClose as-child>
              <button
                ref="cancelButton"
                class="confirm-action confirm-action--cancel"
                type="button"
                @click="cancel"
              >
                {{ t(request?.cancelLabel ?? '') }}
              </button>
            </DialogClose>
            <a
              v-if="request?.confirmHref"
              ref="confirmButton"
              class="confirm-action confirm-action--primary"
              :href="request.confirmHref"
              target="_blank"
              rel="noopener noreferrer"
              @click="accept"
            >{{ t(request.confirmLabel) }}</a>
            <button
              v-else
              ref="confirmButton"
              class="confirm-action"
              :class="request?.destructive ? 'confirm-action--danger' : 'confirm-action--primary'"
              :disabled="recordingReason"
              type="button"
              @click="accept"
            >
              {{ t(request?.confirmLabel ?? '') }}
            </button>
          </div>
        </DialogContent>
      </div>
    </DialogOverlay>
    </Transition>
  </DialogRoot>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { defineAsyncComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { pendingConfirm } from '../lib/confirm'
import { nativeHaptic } from '../lib/pwaPlatform'

// Ordinary confirmations and release announcements never need the task chips.
const DecisionReason = defineAsyncComponent(() => import('./DecisionReason.vue'))

const request = pendingConfirm
const cancelButton = ref<HTMLButtonElement | null>(null)
const confirmButton = ref<HTMLElement | null>(null)

const reasonText = ref('')
const recordingReason = ref(false)
watch(request, () => { reasonText.value = '' })

function accept() {
  if (recordingReason.value) return
  if (request.value) request.value.reason = reasonText.value
  if (request.value) nativeHaptic(request.value.destructive ? 'warning' : 'success')
  request.value?.resolve(true)
}

function cancel() {
  request.value?.resolve(false)
}

function onOpenChange(open: boolean) {
  if (!open) cancel()
}

function onOpenAutoFocus(event: Event) {
  event.preventDefault()
  nextTick(() => {
    if (request.value) {
      const target = request.value.initialFocus === 'confirm' && !request.value.destructive
        ? confirmButton : cancelButton
      target.value?.focus()
    }
  })
}

function onEscapeKeyDown(event: KeyboardEvent) {
  event.preventDefault()
  cancel()
}

onBeforeUnmount(() => {
  request.value?.resolve(false)
})
</script>

<style scoped>
.confirm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  background: rgb(0 0 0 / 55%);
}
.confirm-card {
  width: 100%;
  max-width: 26rem;
  max-height: 100%;
  overflow: auto;
  overflow-wrap: anywhere;
  padding: var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg);
  box-shadow: 0 1.5rem 3rem rgb(0 0 0 / 45%);
}
.confirm-title {
  margin: 0 0 var(--space-2);
  font-weight: 600;
}
.confirm-message {
  margin: 0 0 var(--space-4);
  color: var(--fg2);
  white-space: pre-line;
}
.decision-reason {
  margin-bottom: var(--space-4);
}
.confirm-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-2);
}
.confirm-action {
  text-decoration: none;
  text-align: center;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 6rem;
  min-height: 2.75rem;
  padding: 0 var(--space-3);
  border: 1px solid transparent;
  border-radius: var(--radius);
  color: var(--fg);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  transition:
    background 120ms var(--ease),
    border-color 120ms var(--ease),
    color 120ms var(--ease),
    transform 120ms var(--ease);
}
.confirm-action:active {
  transform: scale(0.98);
}
.confirm-action--cancel {
  border-color: var(--border-strong);
  background: var(--bg3);
}
.confirm-action--cancel:hover {
  background: var(--border-strong);
}
.confirm-action--primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}
.confirm-action--primary:hover {
  border-color: var(--accent-strong);
  background: var(--accent-strong);
  color: var(--on-accent);
}
.confirm-action--danger {
  border-color: var(--error);
  background: var(--error);
  color: white;
}
.confirm-action--danger:hover {
  border-color: color-mix(in srgb, var(--error) 82%, black);
  background: color-mix(in srgb, var(--error) 82%, black);
  color: white;
}
</style>
