<template>
  <main ref="root" class="quick-entry" :aria-label="t('New chat')">
    <!-- The panel floats over other apps with no window chrome, so a quiet
         wordmark says whose it is. The image's alt is its one accessible name;
         nothing here takes focus. -->
    <div class="quick-entry-header">
      <Wordmark size="sm" />
    </div>
    <HomeIntake
      v-if="state === 'ready'"
      ref="intake"
      variant="quick"
      @sending="postQuickSending"
      @send-failed="postQuickSendFailed"
      @created="onCreated"
    />
    <SkeletonLoader v-else-if="state === 'checking'" :label="t('Loading your workspaces')" variant="custom">
      <div class="quick-composer-loading">
        <span class="sk-line sk-line--title"></span>
        <span class="sk-block" style="height: 5rem"></span>
        <div><span class="sk-pill"></span><span class="sk-btn"></span></div>
      </div>
    </SkeletonLoader>
    <p v-else-if="state === 'loadFailed' || state === 'unreachable'" role="alert" class="quick-entry-alert">
      {{ state === 'loadFailed' ? t('Could not load your projects.') : t('Ciaobot isn\'t reachable right now.') }}
      <button type="button" class="btn-small" :aria-busy="retrying || undefined" :aria-disabled="retrying || undefined" @click="retry">
        {{ retrying ? t('Checking…') : t('Try again') }}
      </button>
    </p>
  </main>
</template>

<script setup lang="ts">
import { t } from '../i18n'
// The quick entry page (/quick): Home's composer alone, for Ciaobot for Mac's
// New Chat panel. It runs on the main window's data store, so it never reuses
// fetchAll or any persisting store writer: it writes no ciao-* localStorage key.
// It checks the session itself and never shows a login form inside the panel.
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import HomeIntake from './HomeIntake.vue'
import SkeletonLoader from './SkeletonLoader.vue'
import Wordmark from './Wordmark.vue'
import { useAuthStore } from '../stores/auth'
import { useProjectStore } from '../stores/projects'
import { useKeyboardSettings } from '../composables/useKeyboardSettings'
import { pendingNewChat } from '../lib/newChat'
import { pendingConfirm } from '../lib/confirm'
import { pendingPrompt } from '../lib/prompt'
import { armVoiceMode } from '../lib/voiceHandoff'
import {
  QUICK_ENTRY_PATH,
  QUICK_PANEL_LAYER_HEIGHT,
  QUICK_PANEL_SHOWN_EVENT,
  QUICK_SIGN_IN_REQUIRED_EVENT,
  hasQuickPanel,
  postQuickClose,
  postQuickCreated,
  postQuickHello,
  postQuickNeedsSignIn,
  postQuickResize,
  postQuickSendFailed,
  postQuickSending,
  type QuickPageState,
} from '../lib/quickPanelBridge'

const QUICK_PROBE_TIMEOUT_MS = 4000
const QUICK_BOOT_TIMEOUT_MS = 10000

const router = useRouter()
const store = useProjectStore()
const state = ref<QuickPageState>('checking')
const root = ref<HTMLElement | null>(null)
const intake = ref<InstanceType<typeof HomeIntake> | null>(null)
let runs = 0
/** The run of the check still in flight (probe or bootstrap), 0 when none. */
let liveRun = 0
let signInPending = false
let probeTimer: ReturnType<typeof setTimeout> | undefined
let bootTimer: ReturnType<typeof setTimeout> | undefined
let observer: ResizeObserver | null = null
const retrying = ref(false)

async function retry() {
  if (retrying.value) return
  retrying.value = true
  try {
    await start()
  } finally {
    retrying.value = false
  }
}

function setState(next: QuickPageState): void {
  state.value = next
  postQuickHello(next)
}

/** Raw fetch, not the auth store (it reads a network failure as signed out)
 *  nor api.get (its 401 hook): a timer-driven abort so fake timers drive it. */
async function probe(): Promise<'ok' | 'signIn' | 'unreachable'> {
  const controller = new AbortController()
  const timer = probeTimer = setTimeout(() => controller.abort(), QUICK_PROBE_TIMEOUT_MS)
  try {
    const res = await fetch('/api/auth/check', {
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (res.ok) {
      useAuthStore().authenticated = true
      return 'ok'
    }
    // 401 includes first-run "setup required": the main window shows the wizard.
    return res.status === 401 || res.status === 403 ? 'signIn' : 'unreachable'
  } catch {
    return 'unreachable'
  } finally {
    clearTimeout(timer)
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = bootTimer = setTimeout(() => reject(new Error('Timed out')), ms)
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

/** Check the session and load the composer. A re-check keeps the current state
 *  until its result is known; only the latest run applies; nothing changes while a send is in flight. */
async function start(): Promise<void> {
  const mine = liveRun = ++runs
  try {
    await check(mine)
  } finally {
    if (liveRun === mine) liveRun = 0
  }
}

async function check(mine: number): Promise<void> {
  const result = await probe()
  if (mine !== runs) return
  if (intake.value?.sending) {
    postQuickHello(state.value)
    return
  }
  if (result === 'signIn') {
    // Already signed out: a settled re-check still says hello, once.
    if (state.value === 'signIn') postQuickHello(state.value)
    else enterSignIn()
    return
  }
  if (result === 'unreachable') {
    setState('unreachable')
    return
  }
  void useKeyboardSettings().load().catch(() => {})
  try {
    await withTimeout(store.bootstrapQuickEntry(), QUICK_BOOT_TIMEOUT_MS)
  } catch {
    if (mine === runs && !intake.value?.sending) setState('loadFailed')
    return
  }
  if (mine !== runs) return
  if (intake.value?.sending) {
    postQuickHello(state.value)
    return
  }
  setState('ready')
  await nextTick()
  intake.value?.focus()
}

function enterSignIn(): void {
  const cancelled = liveRun !== 0 && liveRun === runs
  // Invalidate any check in flight so a late answer cannot override sign-in.
  runs++
  // A second 401 (two bootstrap requests) must not post hello and needsSignIn
  // again; but a check this call cancelled still ends with its hello.
  if (state.value === 'signIn') {
    if (cancelled) postQuickHello('signIn')
    return
  }
  if (intake.value?.sending) {
    signInPending = true
    return
  }
  setState('signIn')
  if (hasQuickPanel()) postQuickNeedsSignIn()
  else void router.replace({ name: 'login', query: { returnTo: QUICK_ENTRY_PATH } })
}

watch(() => intake.value?.sending, sending => {
  if (!sending && signInPending) {
    signInPending = false
    enterSignIn()
  }
})

function onShown(): void {
  intake.value?.focus()
  if (intake.value?.sending) {
    postQuickHello(state.value)
    return
  }
  void start()
}

function reportHeight(): void {
  if (!hasQuickPanel()) return
  if (pendingNewChat.value || pendingConfirm.value || pendingPrompt.value || intake.value?.layerOpen) {
    postQuickResize(QUICK_PANEL_LAYER_HEIGHT)
    return
  }
  if (root.value) postQuickResize(root.value.getBoundingClientRect().height)
}
watch(() => [pendingNewChat.value, pendingConfirm.value, pendingPrompt.value, intake.value?.layerOpen], reportHeight)

/** Capture phase on window, so it runs before every other handler sees the key.
 *  The inner layer (a list, a picker, a dialog, a send in flight) owns Escape first. */
function onEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
  if (!hasQuickPanel()) return
  if (pendingNewChat.value || pendingConfirm.value || pendingPrompt.value) return
  if (intake.value?.escapeTaken) return
  intake.value?.discardFailedSend()
  postQuickClose()
  event.preventDefault()
}

function onCreated(chatId: string, voice = false): void {
  if (hasQuickPanel()) postQuickCreated(chatId, { voice })
  else {
    // Same document: the chat's panel claims the arm when it mounts.
    if (voice) armVoiceMode(chatId)
    void router.replace({ name: 'chat-detail', params: { chatId } })
  }
}

onMounted(() => {
  postQuickHello('checking')
  void start()
  window.addEventListener('keydown', onEscape, true)
  window.addEventListener(QUICK_PANEL_SHOWN_EVENT, onShown)
  window.addEventListener(QUICK_SIGN_IN_REQUIRED_EVENT, enterSignIn)
  if (typeof ResizeObserver !== 'undefined' && root.value) {
    observer = new ResizeObserver(reportHeight)
    observer.observe(root.value)
  }
})

onBeforeUnmount(() => {
  // A check still in flight must not post or navigate once the page is gone.
  runs++
  clearTimeout(probeTimer)
  clearTimeout(bootTimer)
  window.removeEventListener('keydown', onEscape, true)
  window.removeEventListener(QUICK_PANEL_SHOWN_EVENT, onShown)
  window.removeEventListener(QUICK_SIGN_IN_REQUIRED_EVENT, enterSignIn)
  observer?.disconnect()
  observer = null
})
</script>

<style scoped>
/* Content-sized, so the measured height is the header's and the composer's. */
.quick-entry {
  flex: 0 0 auto;
  padding: var(--space-5);
}
@media (max-width: 480px) {
  .quick-entry { padding: var(--space-4); }
}
/* Shown in every state, so an error line still reads as Ciaobot's. */
.quick-entry-header {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  margin-bottom: var(--space-3);
}
.quick-composer-loading { display: grid; gap: var(--space-3); }
.quick-composer-loading > div { display: flex; align-items: center; justify-content: space-between; }
.quick-entry-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
}
.quick-entry-alert button[aria-busy="true"] { color: var(--fg2); border-color: var(--accent); }
@media (prefers-reduced-motion: no-preference) {
  .quick-entry-alert button { transition: color 120ms var(--ease), border-color 120ms var(--ease); }
}
</style>
