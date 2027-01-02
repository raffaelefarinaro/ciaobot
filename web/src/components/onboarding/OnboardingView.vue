<script setup lang="ts">
import { t } from '../../i18n'
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api } from '../../lib/api'
import OnboardingShell from './OnboardingShell.vue'
import SkeletonLoader from '../SkeletonLoader.vue'
import OnboardingLocationStage from './OnboardingLocationStage.vue'
import OnboardingRuntimeStage from './OnboardingRuntimeStage.vue'
import OnboardingAccessStage from './OnboardingAccessStage.vue'
import OnboardingCareStage from './OnboardingCareStage.vue'
import OnboardingFinishStage from './OnboardingFinishStage.vue'
import { useOnboardingStore } from '../../stores/onboarding'
import { safeReturnPath } from '../../stores/auth'
import {
  journeySteps,
  readyToAdvance,
  type OnboardingStageContext,
  type OnboardingStep,
  type OnboardingTarget,
  type StageState,
} from '../../lib/onboarding'

const route = useRoute()
const router = useRouter()
const store = useOnboardingStore()

const target = ref<OnboardingTarget>(
  route.query.workspace
    ? { kind: 'workspace', name: String(route.query.workspace) }
    : { kind: 'installation' },
)
const context = ref<OnboardingStageContext>({
  target: target.value,
  workspace: '',
  revision: 0,
  provisioned: false,
})
const step = ref<OnboardingStep>('location')
const direction = ref<'forward' | 'back' | null>(null)
const locationStage = ref<InstanceType<typeof OnboardingLocationStage> | null>(null)
// Every successful journey read remounts Location, so a reload clears a draft
// or an unconfirmed rename even when the workspace name did not change.
const locationEpoch = ref(0)
const runtimeStage = ref<InstanceType<typeof OnboardingRuntimeStage> | null>(null)
const careStage = ref<InstanceType<typeof OnboardingCareStage> | null>(null)
const state = ref<StageState>({ dirty: false, pending: false, canContinue: false, error: null })
const accessState = ref<StageState>({ dirty: false, pending: false, canContinue: false, error: null })
// Nothing may mount until the target, the workspace name and the provisioned
// fact are resolved; otherwise Location initialises against an empty context and
// stays read-only in provisioned installs.
const contextReady = ref(false)
const targetError = ref('')
const committing = ref(false)
const busy = computed(() => store.loading || store.saving || committing.value)
const stageProps = computed(() => ({ context: context.value, busy: busy.value }))
// On the access screen readiness lives in the access stage's own state, so the
// shell's Continue follows it.
const shellContinue = computed(() => readyToAdvance(step.value, state.value, accessState.value))

function update(value: StageState) { state.value = value }
function updateAccess(value: StageState) { accessState.value = value }

// A successful rename moved the onboarding receipt's entry and revision, so the
// next step write waits for a fresh receipt. It stays set until that read lands.
const receiptNeedsReload = ref(false)

// The location stage renamed the workspace through the canonical store. Every
// later stage reads the new identity; the engine owns the receipt move. A
// workspace-target journey can reach Location with Back even though the receipt
// starts at runtime, so its target and resume key must follow the rename.
function onWorkspaceRenamed(value: string): void {
  receiptNeedsReload.value = true
  if (target.value.kind === 'workspace') {
    target.value = { kind: 'workspace', name: value }
    void router.replace({ query: { ...route.query, workspace: value } })
  }
  context.value = { ...context.value, workspace: value, target: target.value }
}

async function load(): Promise<void> {
  await store.load()
  if (!store.error) receiptNeedsReload.value = false
  const [workspaces, setup] = await Promise.allSettled([
    api.get<{ workspaces?: Array<{ name: string }> }>('/api/workspaces'),
    api.get<{ workspace_root?: string }>('/api/setup-status'),
  ])
  const names = workspaces.status === 'fulfilled'
    ? workspaces.value.workspaces?.map(item => item.name) ?? []
    : []
  const progress = store.progress(target.value)
  if (target.value.kind === 'workspace') {
    // A workspace target must be registered and already tracked by the receipt;
    // a stale link is an error, never an installation journey.
    if (!names.includes(target.value.name) || !progress) {
      targetError.value = target.value.name
      return
    }
    context.value.workspace = target.value.name
  } else {
    context.value.workspace = names[0] ?? ''
  }
  context.value.provisioned = setup.status === 'fulfilled' && !!setup.value.workspace_root
  // Only the installation journey can be the short one.
  context.value.journey = target.value.kind === 'installation' ? store.receipt?.installation.journey ?? 'full' : 'full'
  if (progress) step.value = progress.step
  // Location exists only for an open installation journey. A completed or
  // legacy-exempt journey is left exactly as it is, as the route promises.
  if (progress && progress.status !== 'in_progress') {
    await router.replace(validReturn())
    return
  }
  context.value.revision = store.receipt?.revision ?? 0
  // Only a provisioned stage carries the rename state a reload must reset; a
  // fresh (non-provisioned) stage keeps the draft the person typed.
  if (context.value.provisioned) locationEpoch.value++
  contextReady.value = true
}

onMounted(load)

async function advance(): Promise<void> {
  if (!readyToAdvance(step.value, state.value, accessState.value) || busy.value || !contextReady.value) return
  if (step.value === 'location') {
    // A journey closed elsewhere after this screen loaded must not rename its
    // workspace or write a step. A fresh read is the only safe way forward.
    if (store.progress(target.value)?.status !== 'in_progress') {
      state.value = { ...state.value, canContinue: false, error: 'This setup journey is closed. Reload to see its current state.' }
      return
    }
    committing.value = true
    try {
      if (!await locationStage.value?.save()) return
    } finally {
      committing.value = false
    }
    if (receiptNeedsReload.value) {
      // The rename moved the receipt entry and its revision. Do not write the
      // next step against the receipt read before it.
      await store.load()
      if (store.error) return
      receiptNeedsReload.value = false
    }
  }
  if (step.value === 'runtime') {
    committing.value = true
    try {
      if (!await runtimeStage.value?.save()) return
    } finally {
      committing.value = false
    }
  }
  if (step.value === 'care') {
    // Care writes only a timing the person changed; an unchanged one writes nothing.
    committing.value = true
    try {
      if (!await careStage.value?.save()) return
    } finally {
      committing.value = false
    }
  }
  const order = journeySteps(context.value.journey)
  if (step.value === 'finish') {
    if (await store.complete(target.value)) await router.replace(validReturn())
    return
  }
  const next = order[order.indexOf(step.value) + 1]!
  if (await store.setStep(target.value, next)) {
    direction.value = 'forward'
    step.value = next
    context.value.revision = store.receipt?.revision ?? 0
  }
}

function validReturn(): string {
  // Same normalized validation as login, but the journey may not return to
  // itself (`/x/../onboarding` normalizes into it).
  return safeReturnPath(String(route.query.returnTo || '/'), { allowOnboarding: false }) ?? '/'
}

function back(): void {
  const order = journeySteps(context.value.journey)
  const index = order.indexOf(step.value)
  if (index > 0) {
    direction.value = 'back'
    step.value = order[index - 1]!
  }
}

function leave(): void { void router.replace(validReturn()) }

async function reload(): Promise<void> {
  direction.value = null
  targetError.value = ''
  await load()
  const progress = store.progress(target.value)
  if (progress) step.value = progress.step
  // Reload is a deliberate fresh read: put focus back in the journey instead
  // of leaving it on the button that was just removed.
  await nextTick()
  document.getElementById('onboarding-title')?.focus()
}
</script>

<template>
  <section v-if="targetError" class="onboarding-error" role="alert">
    <p>{{ t('Workspace “{name}” is not available for onboarding.').replace('{name}', () => targetError) }}</p>
    <button type="button" @click="router.replace('/')">{{ t('Back to Ciaobot') }}</button>
  </section>
  <p v-else-if="store.error" class="onboarding-error" role="alert">
    {{ t(store.error) }}
    <button type="button" @click="reload">{{ t('Retry') }}</button>
  </p>
  <OnboardingShell
    v-else-if="contextReady"
    :context="context"
    :step="step"
    :direction="direction"
    :busy="busy"
    :error="state.error || accessState.error"
    :conflict="store.conflict"
    :can-continue="shellContinue"
    @continue="advance"
    @back="back"
    @leave="leave"
    @reload="reload"
  >
    <template #stage>
      <OnboardingLocationStage v-if="step === 'location'" :key="locationEpoch" ref="locationStage" v-bind="stageProps" @state="update" @renamed="onWorkspaceRenamed" />
      <OnboardingRuntimeStage v-else-if="step === 'runtime'" ref="runtimeStage" v-bind="stageProps" @state="update" />
      <OnboardingAccessStage v-else-if="step === 'access_memory'" v-bind="stageProps" @state="updateAccess" />
      <OnboardingCareStage v-else-if="step === 'care'" ref="careStage" v-bind="stageProps" @state="update" />
      <OnboardingFinishStage v-else v-bind="stageProps" @state="update" />
    </template>
  </OnboardingShell>
  <SkeletonLoader v-else class="onboarding-loading" variant="custom" :label="t('Loading setup…').replace(/…$/, '')">
    <div class="setup-placeholder">
      <div><span class="sk-line sk-line--title"></span><span class="sk-btn"></span></div>
      <div><span v-for="n in 4" :key="n" class="sk-pill"></span></div>
      <section>
        <span class="sk-line sk-line--title"></span>
        <span class="sk-line sk-line--sub"></span>
        <span class="sk-input"></span>
        <span class="sk-input"></span>
      </section>
      <div><span class="sk-btn"></span><span class="sk-btn"></span></div>
    </div>
  </SkeletonLoader>
</template>

<style scoped>
.onboarding-error { max-width: 760px; margin: var(--space-5, 24px) auto; padding: var(--space-4, 16px); }
.onboarding-loading { flex: 1; min-height: 0; overflow-y: auto; }
.setup-placeholder { display: grid; max-width: 760px; margin: 0 auto; padding: var(--space-5); gap: var(--space-5); }
.setup-placeholder > div { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
.setup-placeholder > section { display: grid; gap: var(--space-4); padding: var(--space-5); border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg2); }
.onboarding-error { border: 1px solid var(--warning); border-radius: var(--radius); }
.onboarding-error button { min-height: 44px; margin-left: 12px; padding: 8px 14px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: transparent; color: var(--fg); font: inherit; cursor: pointer; }
</style>
