<template>
  <div class="login-page">
    <div class="login-shell">
      <!-- RESTARTING SCREEN -->
      <div v-if="isRestarting" class="login-body restarting-body" role="status">
        <CiaoMark v-if="!restartSlow" :progress="markProgress" />
        <p class="line line--banner">
          <Wordmark size="md" />
          <span class="banner-meta">{{ t('// ciaobot is loading config ...') }}</span>
        </p>
        <p v-if="desktopClient" class="line line--sys">
          {{ t('Setup saved. Ciaobot is starting in this app.') }}
        </p>
        <p v-else class="line line--sys">
          {{ t('Ciaobot is finishing setup and moving to the background service. Keep the terminal that started it open until it says setup is complete, then you can close it.') }}
        </p>
        <p class="line line--sys">
          {{ t('When it comes back, log in with the password you just set. A short guided setup then helps you choose your assistant and model.') }}
        </p>

        <div v-if="restartSlow" class="restart-recovery" role="status">
          <p>{{ t('Ciaobot has not come back yet. It may still be starting.') }}</p>
          <div class="restart-actions">
            <button
              type="button"
              class="restart-recheck"
              :aria-disabled="restartChecking ? 'true' : undefined"
              @click="retryRestart"
            >{{ restartChecking ? t('Checking…') : t('Check again') }}</button>
            <button type="button" class="restart-reload" @click="reloadPage">{{ t('Reload page') }}</button>
          </div>
        </div>
      </div>

      <!-- SETUP WIZARD SCREEN -->
      <form v-else-if="isBootstrap" class="login-body setup-wizard" @submit.prevent="doFinish">
        <p class="line line--banner">
          <Wordmark size="md" />
          <span class="banner-meta">{{ desktopClient ? t('// local setup') : t('// tour + local setup') }}</span>
        </p>

        <div class="setup-language">
          <label for="setup-language">{{ t('Interface language') }}</label>
          <InterfaceLanguageSelect id="setup-language" />
        </div>

        <section v-if="!desktopClient" class="setup-run-note" :aria-label="t('First launch instructions')">
          <span class="run-note-kicker">{{ t('First launch from Terminal') }}</span>
          <p>
            {{ t('Keep the terminal that started Ciaobot open while you finish this setup. When setup completes, Ciaobot moves to the background service: you can close the terminal and keep using this tab.') }}
          </p>
        </section>

        <section v-if="!desktopClient" class="setup-tour" :aria-label="t('Ciaobot setup tour')">
          <p class="tour-title">{{ t('Your coding-agent subscription, with a real interface and memory.') }}</p>
          <ul class="tour-list">
            <li>
              <strong>{{ t('Bring your own backend.') }}</strong>
              <span>{{ t('Use Claude Code, Codex, Antigravity or OpenCode. OpenCode also connects to local models.') }}</span>
            </li>
            <li>
              <strong>{{ t('Split your life into workspaces.') }}</strong>
              <span>{{ t('Keep personal, work, clients, and long-running areas separate.') }}</span>
            </li>
            <li>
              <strong>{{ t('Work by project.') }}</strong>
              <span>{{ t('Project files become durable context, so the assistant does not rediscover the same facts every turn.') }}</span>
            </li>
            <li>
              <strong>{{ t('Schedule routines.') }}</strong>
              <span>{{ t('Run workspace-specific chats when you want: reviews, briefs, checks, and maintenance.') }}</span>
            </li>
            <li>
              <strong>{{ t('Archive into a second brain.') }}</strong>
              <span>{{ t('Archive a chat and it remembers what should be: your preferences, the people and projects you mention. Notes are sorted by category, and you can change those categories any time after setup. Past Claude Code, OpenCode and Codex conversations are not imported on their own; ask Ciaobot to import them when you want them filed. Confident facts go into your notes, and anything uncertain waits on the Unsure list for you to accept.') }}</span>
            </li>
            <li>
              <strong>{{ t('Files, with history.') }}</strong>
              <span>{{ t('Create, preview, edit, and restore workspace files right from the UI.') }}</span>
            </li>
          </ul>
        </section>

        <div class="form-group">
          <label for="setup-workspace">{{ t('Ciaobot folder') }}</label>
          <div class="input-row">
            <input
              id="setup-workspace"
              v-model="workspace"
              type="text"
              class="form-input"
              placeholder="~/Ciaobot"
              required
              :disabled="loading"
            />
            <button
              id="setup-workspace-browse"
              type="button"
              class="btn-small"
              :disabled="loading"
              @click="openPicker('workspace')"
            >{{ t('Browse…') }}</button>
          </div>
          <span class="hint">{{ t('Holds Ciaobot\'s data and your notes. Pick an empty folder for a fresh start, or a folder of notes you already have: they stay where they are and are not moved or uploaded.') }}</span>
          <span
            v-if="cloudSyncWarning"
            id="setup-workspace-cloud-warning"
            class="hint hint--warn"
            role="note"
          >{{ cloudSyncWarning }}</span>
          <span
            v-if="macosAccessNote"
            id="setup-workspace-macos-access-note"
            class="hint"
            role="note"
          >{{ macosAccessNote }}</span>
          <label class="notes-choice"><input v-model="separateNotes" type="checkbox" :disabled="loading"> {{ t('Keep my notes in a separate existing folder') }}</label>
          <template v-if="separateNotes">
            <label for="setup-notes-folder">{{ t('Notes folder on the Ciaobot computer') }}</label>
            <div class="input-row">
              <input id="setup-notes-folder" v-model="notesFolder" class="form-input" autocomplete="off" :disabled="loading" @change="inspectNotesFolder">
              <button id="setup-notes-browse" type="button" class="btn-small" :disabled="loading" @click="openPicker('notes')">{{ t('Browse…') }}</button>
            </div>
            <span class="hint">{{ t('Ciaobot\'s data and credentials stay in the Ciaobot folder; your notes stay in this folder. Your cloud client manages any syncing.') }}</span>
            <span v-if="notesError" class="hint hint--warn" role="alert">{{ notesError }}</span>
            <span v-else-if="notesResolved" class="hint">{{ t('Notes:') }} {{ notesResolved }} · {{ t('Ciaobot data:') }} {{ workspace }}</span>
          </template>
        </div>

        <div v-if="folderInspecting" class="form-group">
          <span class="hint">{{ t('Checking the folder for existing workspaces…') }}</span>
        </div>
        <div v-else-if="detectedWorkspaces.length" class="form-group detected-workspaces">
          <span class="group-label">{{ t('Workspaces found') }}</span>
          <ul class="workspace-chips" :aria-label="t('Detected workspaces')">
            <li
              v-for="name in detectedWorkspaces"
              :key="name"
              class="workspace-chip"
            >{{ name }}</li>
          </ul>
          <span class="hint">
            {{ detectedWorkspaces.length === 1 ? t('Ciaobot uses this workspace in place.') : t('Ciaobot uses these workspaces in place.') }}
            {{ t('Rename them or add more in Settings → Workspace after setup.') }}
          </span>
        </div>
        <div v-else class="form-group">
          <label for="setup-workspace-name">{{ t('Workspace name') }}</label>
          <input
            id="setup-workspace-name"
            v-model="workspaceName"
            type="text"
            class="form-input"
            :placeholder="t('personal')"
            :disabled="loading"
          />
          <span class="hint">{{ t('A short name, such as personal or work. You can add more workspaces later.') }}</span>
        </div>

        <div class="form-group">
          <label for="setup-password">{{ t('Password') }}</label>
          <input
            id="setup-password"
            v-model="password"
            type="password"
            class="form-input"
            :placeholder="t('choose a password')"
            autocomplete="new-password"
            required
            :disabled="loading"
          />
          <label for="setup-password-confirm">{{ t('Confirm password') }}</label>
          <input
            id="setup-password-confirm"
            v-model="passwordConfirm"
            type="password"
            class="form-input"
            :placeholder="t('type it again')"
            autocomplete="new-password"
            required
            :disabled="loading"
          />
          <span class="hint">{{ t('You type this to open Ciaobot in a browser or connect another device. At least {n} characters. Change it later in Settings → Devices → Password.').replace('{n}', String(minPasswordLength)) }}</span>
          <span v-if="passwordProblem" class="hint hint--warn">{{ passwordProblem }}</span>
        </div>

        <div class="wizard-footer">
          <p class="hint">{{ t('Next, a short guided setup helps you choose your assistant and model.') }}</p>
          <button
            class="prompt-submit btn-primary"
            :disabled="!canFinish || loading"
            type="submit"
          >
            {{ loading ? t('Finishing…') : t('Finish setup') }}
          </button>

          <p v-if="error" class="line line--error">
            <span class="prompt prompt--err">!</span>{{ error }}
          </p>
        </div>

        <!-- FOLDER PICKER MODAL -->
        <div v-if="pickerOpen" class="picker-overlay" @click.self="closePicker">
          <div
            class="picker-modal"
            role="dialog"
            :aria-label="pickerTarget === 'notes' ? t('Notes folder on the Ciaobot computer') : t('Choose workspace folder')"
          >
            <div class="picker-head">
              <span class="picker-title">{{ pickerTarget === 'notes' ? t('Notes folder on the Ciaobot computer') : t('Choose Workspace Folder') }}</span>
              <span class="picker-help">
                {{ t('Click a folder below to open it, or create one at the bottom. Nothing is selected until you press') }} <strong>{{ t('Use this folder') }}</strong>.
              </span>
              <span class="picker-current-label">{{ t('Currently viewing') }}</span>
              <code class="picker-path">{{ pickerDisplayPath || '…' }}</code>
            </div>
            <div class="picker-toolbar">
              <button
                type="button"
                class="btn-small"
                :disabled="!pickerParent || pickerLoading"
                @click="loadPickerDirs(pickerParent!)"
              >↑ {{ t('Up') }}</button>
              <button
                type="button"
                class="btn-small"
                :disabled="pickerLoading"
                @click="loadPickerDirs()"
              >~ {{ t('Home') }}</button>
            </div>
            <ul class="picker-list">
              <li v-for="dir in pickerDirs" :key="dir.path">
                <button
                  type="button"
                  class="picker-dir"
                  :disabled="pickerLoading"
                  @click="loadPickerDirs(dir.path)"
                >{{ dir.name }}/</button>
              </li>
              <li v-if="!pickerLoading && !pickerDirs.length" class="picker-empty">
                {{ t('No subfolders here — create one below, or use this folder as it is.') }}
              </li>
            </ul>
            <div class="picker-new-block">
              <span class="picker-new-label">{{ t('Or create a new folder here') }}</span>
              <div class="picker-new">
                <input
                  v-model="newFolderName"
                  type="text"
                  class="form-input"
                  :placeholder="t('e.g. ciaobot')"
                  :disabled="pickerLoading"
                  @keydown.enter.prevent="createPickerFolder"
                />
                <button
                  type="button"
                  class="btn-small"
                  :disabled="!newFolderName.trim() || pickerLoading"
                  @click="createPickerFolder"
                >{{ t('Create folder') }}</button>
              </div>
            </div>
            <p v-if="pickerError" class="line line--error">
              <span class="prompt prompt--err">!</span>{{ pickerError }}
            </p>
            <div class="picker-footer">
              <button type="button" class="btn-small" @click="closePicker">{{ t('Cancel') }}</button>
              <button
                type="button"
                class="prompt-submit picker-select"
                :disabled="!pickerPath || pickerLoading"
                @click="selectPickerFolder"
              >{{ t('Use this folder') }}{{ pickerFolderName ? `: ${pickerFolderName}` : '' }}</button>
            </div>
          </div>
        </div>
      </form>

      <!-- STANDARD LOGIN FORM -->
      <!-- A plain labelled password field, not a terminal prompt: the old
           "$ auth_token: paste token ↵" line hid which field takes
           the password, and people could not tell where to type. -->
      <form v-else class="login-body login-form" @submit.prevent="doLogin">
        <p class="line line--banner">
          <Wordmark size="md" />
        </p>
        <h1 class="login-title">{{ t('Enter your password') }}</h1>
        <p class="login-lede">{{ t('Enter your Ciaobot password. The installer picks one for you; you can change it in Settings.') }}</p>
        <label class="login-label" for="login-token">{{ t('Password') }}</label>
        <div class="login-row">
          <input
            id="login-token"
            v-model="token"
            type="password"
            class="login-input"
            autofocus
            autocomplete="current-password"
            :aria-invalid="error ? 'true' : undefined"
            :aria-describedby="error ? 'login-error' : undefined"
            :disabled="loading"
          />
          <button
            class="login-submit"
            :disabled="!token || loading"
            type="submit"
          >{{ loading ? t('Logging in…') : t('Log in') }}</button>
        </div>
        <p v-if="error" id="login-error" class="login-error" role="alert">{{ error }}</p>
        <div v-if="onHost" class="login-host">
          <button type="button" class="login-host-signin" :aria-disabled="hostSignInBusy ? 'true' : undefined" @click="hostSignIn">
            {{ hostSignInBusy ? t('Opening…') : t('Sign in on this computer') }}
          </button>
          <p class="login-host-status" role="status" aria-live="polite">{{ t(hostSignInStatus) }}<template v-if="hostSignInFallback"> <code class="login-host-command">ciao setup-url --workspace ~/Ciaobot</code> {{ t('If your Ciaobot folder is somewhere else, put its path after --workspace.') }}</template></p>
        </div>
        <a
          class="login-help"
          :href="PASSWORD_HELP_URL"
          target="_blank"
          rel="noopener"
        >{{ t('Forgot your password?') }}</a>
      </form>
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '@/i18n'
import Wordmark from './Wordmark.vue'
import { ref, computed, inject, onMounted, onUnmounted, watch } from 'vue'
import CiaoMark from './CiaoMark.vue'
import { useConnectingMark } from '../composables/useConnectingMark'
import { useAuthStore } from '../stores/auth'
import type { SetupStatus } from '../lib/types'
import { errorMessage } from '../lib/errorMessage'
import { api } from '../lib/api'
import { isHostOrigin } from '../lib/hostOrigin'
import { useSetupFolderPicker } from './onboarding/useSetupFolderPicker'
import InterfaceLanguageSelect from './InterfaceLanguageSelect.vue'
import { isDesktopClient } from '../lib/pwaPlatform'

const auth = useAuthStore()
const token = ref('')
const error = ref('')
const loading = ref(false)
const desktopClient = isDesktopClient()

// Setup Wizard states
const isBootstrap = ref(false)
const workspace = ref('~/Ciaobot')
// Password protection is not optional (server-side too: /api/setup/finish
// rejects a setup without one), so the wizard always asks for it.
const minPasswordLength = 4

// The website's answer to "where is my password": it lives in the host's
// workspace .env. The login page links here because the person locked out is
// exactly the one who cannot ask Ciaobot.
const PASSWORD_HELP_URL = 'https://www.raffaelefarinaro.com/ciaobot/#password'

// The server answers a wrong password with a bare "invalid token"; say what
// happened in the words the page uses.
function loginErrorMessage(e: unknown): string {
  const status = (e as { status?: number } | null)?.status
  if (status === 401) return t('That password did not work. Check it and try again.')
  if (status === 429) return t('Too many tries. Wait a minute, then try again.')
  return t('Could not reach Ciaobot. Check that it is running on the host computer.')
}
const password = ref('')
const passwordConfirm = ref('')
const passwordProblem = computed(() => {
  const value = password.value
  if (!value) return ''
  if (value.length < minPasswordLength) {
    return t('Use at least {n} characters.').replace('{n}', String(minPasswordLength))
  }
  if (passwordConfirm.value && passwordConfirm.value !== value) {
    return t('The two passwords do not match.')
  }
  return ''
})
const passwordReady = computed(
  () => password.value.length >= minPasswordLength && passwordConfirm.value === password.value,
)
const isRestarting = inject('setupRestarting', ref(false))
const setupEngineAlive = inject<() => void>('setupEngineAlive', () => {})
const restartSlow = ref(false)
const markProgress = useConnectingMark(computed(() => isRestarting.value && !restartSlow.value))
const restartChecking = ref(false)
// A restart check never stacks: one bounded request at a time, and it is
// abandoned when the screen leaves. The setup status endpoint is public and
// same-origin, so the check survives the engine restarting under it.
const SETUP_RESTART_POLL_MS = 2000
const SETUP_RESTART_RECOVERY_MS = 20_000
const SETUP_RESTART_PROBE_TIMEOUT_MS = 5000
let restartTimer: ReturnType<typeof setTimeout> | null = null
let restartProbe: AbortController | null = null
let restartStartedAt = 0
let restartActive = false
let restartGeneration = 0
const workspaceName = ref('personal')
const separateNotes = ref(false)
const notesFolder = ref('')
const notesResolved = ref('')
const notesIdentity = ref('')
const notesError = ref('')
let notesInspection = 0

async function inspectNotesFolder() {
  const requested = notesFolder.value.trim()
  const root = workspace.value.trim()
  const id = ++notesInspection
  notesResolved.value = ''
  notesIdentity.value = ''
  notesError.value = ''
  if (!requested || !root) return
  try {
    const data = await api.get<{ notes_resolved: string; notes_identity: string }>(`/api/setup/inspect-folder?path=${encodeURIComponent(root)}&notes_folder=${encodeURIComponent(requested)}`)
    if (id === notesInspection && requested === notesFolder.value.trim() && root === workspace.value.trim()) {
      notesResolved.value = data.notes_resolved
      notesIdentity.value = data.notes_identity
    }
  } catch (e) {
    if (id === notesInspection) notesError.value = errorMessage(e, t('Could not inspect the notes folder.'))
  }
}
watch([notesFolder, workspace, separateNotes], () => {
  notesInspection++
  notesResolved.value = ''
  notesIdentity.value = ''
  notesError.value = ''
}, { flush: 'sync' })

// Folder inspection: when the chosen workspace folder already contains
// nested workspace directories (e.g. memory-vault/personal/, memory-vault/work/),
// the wizard hides the "First Workspace" text field and shows them as
// read-only chips. The server adopts them on /api/setup/finish.
const folderInspecting = ref(false)
const detectedWorkspaces = ref<string[]>([])
const cloudSyncWarning = ref('')
const macosAccessNote = ref('')
let inspectToken = 0

async function inspectWorkspaceFolder(rawPath: string) {
  const token = ++inspectToken
  const path = rawPath.trim()
  if (!path) {
    detectedWorkspaces.value = []
    cloudSyncWarning.value = ''
    macosAccessNote.value = ''
    folderInspecting.value = false
    return
  }
  folderInspecting.value = true
  try {
    const data = await api.get<{
      mode: string
      existing_workspaces: string[]
      cloud_sync_warning?: string
      macos_access_note?: string
    }>(`/api/setup/inspect-folder?path=${encodeURIComponent(path)}`)
    if (token !== inspectToken) return
    detectedWorkspaces.value = data.existing_workspaces || []
    cloudSyncWarning.value = data.cloud_sync_warning || ''
    macosAccessNote.value = data.macos_access_note || ''
  } catch {
    // Network or guard error: fall back to the text field, the same as
    // before this probe existed.
    if (token !== inspectToken) return
    detectedWorkspaces.value = []
    cloudSyncWarning.value = ''
    macosAccessNote.value = ''
  } finally {
    if (token === inspectToken) folderInspecting.value = false
  }
}

// Folder picker modal (server-backed: browsers cannot give absolute paths)
interface DirListing {
  path: string
  display_path: string
  parent: string | null
  dirs: Array<{ name: string; path: string }>
  home: string
}
const pickerOpen = ref(false)
const pickerPath = ref('')
const pickerDisplayPath = ref('')
const pickerParent = ref<string | null>(null)
const pickerDirs = ref<Array<{ name: string; path: string }>>([])
const pickerError = ref('')
const pickerLoading = ref(false)
const newFolderName = ref('')

// Basename of the folder the picker is currently showing, so the confirm button
// names what it will select instead of an anonymous "this folder".
const pickerFolderName = computed(() => {
  const path = pickerDisplayPath.value || pickerPath.value
  const trimmed = path.replace(/\/+$/, '')
  if (!trimmed || trimmed === '~') return ''
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
})

function fetchListing(path?: string): Promise<DirListing> {
  const query = path ? `?path=${encodeURIComponent(path)}` : ''
  return api.get<DirListing>(`/api/setup/list-dirs${query}`)
}

function applyPickerListing(listing: DirListing) {
  pickerPath.value = listing.path
  pickerDisplayPath.value = listing.display_path
  pickerParent.value = listing.parent
  pickerDirs.value = listing.dirs || []
}

type PickerTarget = 'workspace' | 'notes'
const pickerTarget = ref<PickerTarget>('workspace')
const nativePicker = useSetupFolderPicker([workspace, notesFolder, separateNotes, loading, isBootstrap])

function applyFolder(target: PickerTarget, path: string) {
  if (target === 'notes') {
    notesFolder.value = path
    void inspectNotesFolder()
  } else {
    workspace.value = path
  }
}

async function openPicker(target: PickerTarget) {
  if (nativePicker.available) {
    const path = await nativePicker.pick()
    if (path === null) return
    if (path !== undefined) return applyFolder(target, path)
  }
  pickerTarget.value = target
  pickerOpen.value = true
  pickerPath.value = ''
  pickerDisplayPath.value = ''
  pickerParent.value = null
  pickerDirs.value = []
  pickerError.value = ''
  newFolderName.value = ''
  pickerLoading.value = true
  try {
    const current = (target === 'notes' ? notesFolder : workspace).value.trim()
    let listing: DirListing
    if (current) {
      try {
        listing = await fetchListing(current)
      } catch {
        // field value is not an existing folder on the server: start at home
        listing = await fetchListing()
      }
    } else {
      listing = await fetchListing()
    }
    applyPickerListing(listing)
  } catch (e) {
    pickerError.value = errorMessage(e, t('failed to list folder'))
  } finally {
    pickerLoading.value = false
  }
}

async function loadPickerDirs(path?: string) {
  pickerLoading.value = true
  pickerError.value = ''
  try {
    applyPickerListing(await fetchListing(path))
  } catch (e) {
    pickerError.value = errorMessage(e, t('failed to list folder'))
  } finally {
    pickerLoading.value = false
  }
}

async function createPickerFolder() {
  const name = newFolderName.value.trim()
  if (!name || !pickerPath.value) return
  pickerLoading.value = true
  pickerError.value = ''
  try {
    const listing = await api.post<DirListing>('/api/setup/mkdir', {
      path: pickerPath.value,
      name,
    })
    // The server returns the parent listing. Step into the folder that was just
    // created so "Use this folder" means the new one — leaving the picker on the
    // parent is how people end up selecting their home directory by accident.
    const created = (listing.dirs || []).find((dir) => dir.name === name)
    applyPickerListing(created ? await fetchListing(created.path) : listing)
    newFolderName.value = ''
  } catch (e) {
    pickerError.value = errorMessage(e, t('failed to create folder'))
  } finally {
    pickerLoading.value = false
  }
}

function selectPickerFolder() {
  if (!pickerPath.value) return
  applyFolder(pickerTarget.value, pickerPath.value)
  pickerOpen.value = false
}

function closePicker() {
  pickerOpen.value = false
}

const onHost = isHostOrigin()
const hostSignInBusy = ref(false)
const hostSignInStatus = ref('')
const hostSignInFallback = ref(false)
const HOST_SIGN_IN_POLL_MS = 2000
const HOST_SIGN_IN_POLL_LIMIT_MS = 120_000
let hostSignInTimer: ReturnType<typeof setTimeout> | null = null

function stopHostSignInPoll() {
  if (hostSignInTimer !== null) {
    clearTimeout(hostSignInTimer)
    hostSignInTimer = null
  }
}

function startHostSignInPoll() {
  stopHostSignInPoll()
  const startedAt = Date.now()
  const tick = async () => {
    await auth.check()
    // Unmount (or a new poll) cleared the handle while the check was in flight.
    if (hostSignInTimer === null) return
    if (auth.authenticated) {
      stopHostSignInPoll()
      window.location.replace('/')
    } else if (Date.now() - startedAt >= HOST_SIGN_IN_POLL_LIMIT_MS) {
      stopHostSignInPoll()
      hostSignInStatus.value = 'If a signed-in tab opened in another browser, use that one.'
    } else {
      hostSignInTimer = setTimeout(tick, HOST_SIGN_IN_POLL_MS)
    }
  }
  hostSignInTimer = setTimeout(tick, HOST_SIGN_IN_POLL_MS)
}

async function hostSignIn() {
  if (hostSignInBusy.value) return
  hostSignInBusy.value = true
  hostSignInStatus.value = ''
  hostSignInFallback.value = false
  try {
    await api.post('/api/auth/host-sign-in')
    hostSignInStatus.value =
      'A signed-in Ciaobot tab is opening in your default browser. Then choose a new password in Settings → Devices → Password.'
    startHostSignInPoll()
  } catch (e) {
    const { status, payload } = e as { status?: number; payload?: { reason?: string } }
    const reason = payload?.reason
    if (status === 429) {
      hostSignInStatus.value = 'A sign-in page was just opened. Look for it in your browser.'
    } else if (reason === 'not_on_host') {
      hostSignInStatus.value = 'This only works in a browser on the computer running Ciaobot.'
    } else if (reason === 'setup_required') {
      hostSignInStatus.value = 'Finish setting up Ciaobot first, then sign in.'
    } else if (reason === 'no_loopback_http') {
      hostSignInStatus.value = 'Browser sign-in is unavailable. Sign in here with your password.'
    } else if (reason === 'no_desktop' || reason === 'open_failed' || reason === 'no_workspace') {
      hostSignInFallback.value = true
      hostSignInStatus.value =
        'Ciaobot could not open a browser here. Run this in a terminal on this computer, then open the link it prints:'
    } else {
      hostSignInStatus.value = 'Could not start the sign-in. Use the steps behind “Forgot your password?”.'
    }
  } finally {
    hostSignInBusy.value = false
  }
}

async function doLogin() {
  loading.value = true
  error.value = ''
  try {
    await auth.login(token.value)
  } catch (e) {
    error.value = loginErrorMessage(e)
  } finally {
    loading.value = false
  }
}

async function fetchSetupStatus() {
  try {
    const status = await api.get<SetupStatus>('/api/setup-status')
    isBootstrap.value = !!status.bootstrap
  } catch {
    isBootstrap.value = false
  }
}

const canFinish = computed(() => {
  if (!workspace.value.trim()) {
    return false
  }
  if (!passwordReady.value) {
    return false
  }
  if (separateNotes.value && (!notesResolved.value || !notesIdentity.value)) return false
  return true
})

async function doFinish() {
  if (loading.value || !canFinish.value) return
  loading.value = true
  error.value = ''
  try {
    // When the chosen folder already contains nested workspace directories,
    // the server adopts them via detect_nested_workspaces. The text field is
    // hidden in that case, so skip sending workspace_name to avoid clobbering
    // the discovered set.
    const sendName = separateNotes.value || detectedWorkspaces.value.length === 0
    const finishBody: Record<string, unknown> = {
      workspace: workspace.value,
      // vault_root and vault_mode are intentionally omitted: the server
      // inspects the chosen folder — empty scaffolds a fresh vault at
      // memory-vault/, existing notes are adapted in place by the
      // onboarding agent. The port and the provider are not asked here:
      // the engine keeps the port it serves on, and the guided onboarding
      // that opens after setup owns the runtime and model choice.
      password: password.value,
      restart: true,
    }
    if (sendName) {
      finishBody.workspace_name = workspaceName.value.trim() || 'personal'
    }
    if (separateNotes.value) {
      finishBody.notes_folder = notesFolder.value.trim()
      finishBody.notes_resolved = notesResolved.value
      finishBody.notes_identity = notesIdentity.value
    }
    await api.post('/api/setup/finish', finishBody)
    isRestarting.value = true
    if (pollInterval) {
      clearInterval(pollInterval)
      pollInterval = null
    }
    // The engine restarts on the port this page already uses, so the public
    // same-origin setup status is the restart check.
    startRestartPoll()
  } catch (e) {
    error.value = errorMessage(e, t('setup finish failed'))
  } finally {
    loading.value = false
  }
}

// The finish response only says the write landed. The engine may be about to
// restart (or may have handed off to the service), so wait for the public
// setup status to stop reporting bootstrap. One bounded request at a time;
// the loop stops on success, at the visible recovery, and on unmount. It never
// posts setup again: a recovery check cannot restart the engine.
function stopRestartPoll(): void {
  restartActive = false
  restartGeneration += 1
  if (restartTimer !== null) {
    clearTimeout(restartTimer)
    restartTimer = null
  }
  restartProbe?.abort()
  restartProbe = null
  restartChecking.value = false
}

async function setupRestartReady(): Promise<boolean> {
  const controller = new AbortController()
  restartProbe = controller
  const timer = setTimeout(() => controller.abort(), SETUP_RESTART_PROBE_TIMEOUT_MS)
  try {
    const response = await fetch('/api/setup-status', {
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'manual',
      signal: controller.signal,
    })
    if (!response.ok) return false
    const payload = await response.json() as { bootstrap?: unknown }
    if (payload?.bootstrap !== false) return false
    // The normal health probe may still be backing off from the restart.
    // Clear its stale outage before revealing the password form.
    setupEngineAlive()
    return true
  } catch {
    // A refused request, a timeout, or HTML from a proxy all mean the same
    // thing here: setup has not answered yet.
    return false
  } finally {
    clearTimeout(timer)
    if (restartProbe === controller) restartProbe = null
  }
}

function scheduleRestartCheck(): void {
  if (!restartActive || restartTimer !== null) return
  restartTimer = setTimeout(() => {
    restartTimer = null
    void checkSetupRestart()
  }, SETUP_RESTART_POLL_MS)
}

async function checkSetupRestart(): Promise<void> {
  if (!restartActive || restartChecking.value) return
  const generation = restartGeneration
  restartChecking.value = true
  let ready = false
  try {
    ready = await setupRestartReady()
  } finally {
    restartChecking.value = false
  }
  if (!restartActive || generation !== restartGeneration) return
  if (ready) {
    stopRestartPoll()
    isBootstrap.value = false
    isRestarting.value = false
    return
  }
  if (Date.now() - restartStartedAt >= SETUP_RESTART_RECOVERY_MS) {
    stopRestartPoll()
    restartSlow.value = true
    return
  }
  scheduleRestartCheck()
}

function startRestartPoll(): void {
  stopRestartPoll()
  restartActive = true
  restartSlow.value = false
  restartStartedAt = Date.now()
  void checkSetupRestart()
}

async function retryRestart(): Promise<void> {
  if (restartChecking.value) return
  // The recovery stays mounted while this one check runs, so the button keeps
  // its focus and its "Checking…" state instead of the screen disappearing.
  restartActive = false
  restartGeneration += 1
  if (restartTimer !== null) {
    clearTimeout(restartTimer)
    restartTimer = null
  }
  restartChecking.value = true
  try {
    const ready = await setupRestartReady()
    if (!ready) return
    stopRestartPoll()
    isBootstrap.value = false
    isRestarting.value = false
  } finally {
    restartChecking.value = false
  }
}

function reloadPage(): void {
  window.location.reload()
}

let pollInterval: ReturnType<typeof setInterval> | null = null

watch(isBootstrap, (newVal) => {
  if (newVal) {
    if (!pollInterval) {
      pollInterval = setInterval(async () => {
        try {
          const status = await api.get<SetupStatus>('/api/setup-status')
          isBootstrap.value = !!status.bootstrap
        } catch {
          // ignore transient poll errors
        }
      }, 2000)
    }
  } else {
    if (pollInterval) {
      clearInterval(pollInterval)
      pollInterval = null
    }
  }
}, { immediate: true })

// Re-probe whenever the chosen folder changes, so the chips ↔ text-field
// swap is responsive to Browse… picks. Only runs in bootstrap mode.
watch(workspace, (path) => {
  if (isBootstrap.value) inspectWorkspaceFolder(path || '')
})

onMounted(async () => {
  await fetchSetupStatus()
  if (isBootstrap.value) {
    inspectWorkspaceFolder(workspace.value || '')
  }
})

onUnmounted(() => {
  isRestarting.value = false
  stopHostSignInPoll()
  stopRestartPoll()
  if (pollInterval) {
    clearInterval(pollInterval)
    pollInterval = null
  }
})
</script>

<style scoped>
.login-page {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  height: 100dvh;
  overflow-y: auto;
  padding: 20px;
}

.login-shell {
  width: 100%;
  max-width: 680px;
  margin: auto 0;
  background: var(--bg2);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  overflow: hidden;
  box-shadow:
    0 24px 48px rgba(0, 0, 0, 0.45),
    0 0 0 1px rgba(255, 77, 109, 0.08);
}

.login-body {
  padding: 20px 22px 26px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: var(--text-base);
  line-height: 1.6;
}

.setup-wizard {
  gap: 12px;
}

.setup-language {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  color: var(--fg2);
}

.setup-run-note {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: var(--radius-sm);
}
.setup-run-note p {
  margin: 0;
  color: var(--fg2);
  font-size: var(--text-xs);
  line-height: 1.45;
}
.run-note-kicker {
  color: var(--accent);
  font-size: var(--text-xs);
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.3px;
}

.setup-tour {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 0;
  border-top: 1px dashed var(--border);
  border-bottom: 1px dashed var(--border);
}
.tour-title {
  margin: 0;
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: 700;
}
.tour-list {
  list-style: none;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 14px;
  margin: 0;
  padding: 0;
}
.tour-list li {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: 10px;
  border-left: 2px solid var(--border-strong);
}
.tour-list strong {
  color: var(--fg2);
  font-size: var(--text-sm);
}
.tour-list span {
  color: var(--fg3);
  font-size: var(--text-xs);
  line-height: 1.4;
}

.line {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.line--banner {
  align-items: baseline;
  gap: 12px;
  margin-bottom: 8px;
}
.banner-meta {
  color: var(--fg3);
  font-size: var(--text-xs);
  letter-spacing: 0.3px;
}

.line--sys {
  color: var(--fg3);
  font-size: var(--text-sm);
}

.prompt {
  color: var(--accent);
  font-weight: 700;
  flex-shrink: 0;
}
.prompt--err {
  color: var(--error-text);
}

.prompt-submit {
  flex-shrink: 0;
  background: var(--accent);
  color: var(--on-accent);
  border: none;
  border-radius: var(--radius-sm);
  padding: 4px 10px;
  font-family: var(--font);
  font-size: var(--text-base);
  font-weight: 700;
  cursor: pointer;
  min-width: 36px;
  transition: background 120ms var(--ease), transform 120ms var(--ease);
}
.prompt-submit:hover:not(:disabled) { background: var(--accent-strong); }
.prompt-submit:active:not(:disabled) { transform: scale(0.96); }
.prompt-submit:disabled {
  background: var(--bg3);
  color: var(--fg3);
  cursor: not-allowed;
}

/* Login: one field, said plainly. Sans throughout and the same input
   vocabulary as the setup form, so it reads as a form, not a prompt. */
.login-form {
  gap: 0;
  padding: 28px 28px 30px;
}
.login-form .line--banner { margin-bottom: 20px; }
.login-title {
  margin: 0;
  color: var(--fg);
  font-size: calc(22px * var(--font-scale));
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.25;
}
.login-lede {
  margin: 6px 0 22px;
  color: var(--fg2);
  font-size: var(--text-base);
  line-height: 1.5;
}
.login-label {
  margin-bottom: 6px;
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: 600;
}
.login-row {
  display: flex;
  gap: 8px;
}
.login-input {
  flex: 1;
  min-width: 0;
  min-height: var(--touch);
  padding: 0 14px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font);
  /* 16px keeps iOS from zooming into the field on focus. */
  font-size: 16px;
  caret-color: var(--accent);
  transition: border-color 120ms var(--ease), box-shadow 120ms var(--ease);
}
.login-input:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent);
}
.login-input[aria-invalid="true"] { border-color: var(--error); }
.login-submit {
  flex-shrink: 0;
  min-height: var(--touch);
  padding: 0 20px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: var(--on-accent);
  font-family: var(--font);
  font-size: var(--text-base);
  font-weight: 700;
  cursor: pointer;
  transition: background 120ms var(--ease), transform 120ms var(--ease);
}
.login-submit:hover:not(:disabled) { background: var(--accent-strong); }
.login-submit:active:not(:disabled) { transform: scale(0.97); }
.login-submit:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.login-submit:disabled {
  background: var(--bg3);
  color: var(--fg3);
  cursor: not-allowed;
}
.login-error {
  margin: 10px 0 0;
  color: var(--error-text);
  font-size: var(--text-sm);
}
.login-help {
  align-self: flex-start;
  margin-top: 18px;
  color: var(--accent);
  font-size: var(--text-base);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.login-host {
  margin-top: 18px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}
.login-host-signin {
  min-height: var(--touch);
  padding: 0 16px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-family: var(--font);
  font-size: var(--text-base);
  cursor: pointer;
}
.login-host-signin:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.login-host-signin:hover:not([aria-disabled='true']) { background: var(--bg3); }
.login-host-signin[aria-disabled='true'] { opacity: 0.6; cursor: default; }
.login-host-status { margin: 0; color: var(--fg2); font-size: var(--text-sm); }
.login-host-status:not(:empty) { margin-top: 8px; }
.login-host-command {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, monospace);
  font-size: var(--text-sm);
  font-variant-ligatures: none;
  user-select: all;
  overflow-wrap: anywhere;
}
.login-help:hover { color: var(--accent-strong); }
.login-help:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 2px; }

.line--error {
  color: var(--error-text);
  font-size: var(--text-sm);
}

/* Form inputs styling */
.form-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.form-group label {
  color: var(--fg2);
  font-size: var(--text-sm);
  font-weight: 600;
}
/* Space a field's second label (Confirm password) off the input above it. */
.form-group > .form-input + label { margin-top: 8px; }
.group-label {
  color: var(--fg2);
  font-size: var(--text-sm);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
/* A checkbox option, not a field label: sentence case like the hints. */
.form-group label.notes-choice {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  font-weight: 400;
  text-transform: none;
  letter-spacing: normal;
  cursor: pointer;
}
#setup-notes-folder { min-height: 44px; }
.notes-choice input:focus-visible, #setup-notes-folder:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.form-input {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 8px 12px;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--text-sm);
  transition: border-color 120ms var(--ease);
}
.form-input:focus {
  outline: none;
  border-color: var(--accent);
}
.form-input:disabled {
  background: var(--bg3);
  color: var(--fg3);
  cursor: not-allowed;
}
.hint {
  color: var(--fg3);
  font-size: var(--text-xs);
  line-height: 1.4;
}
.hint strong {
  color: var(--fg2);
}
.hint--warn {
  color: var(--warning);
}

.detected-workspaces {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.workspace-chips {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.workspace-chip {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg);
  color: var(--fg2);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, monospace);
  font-size: var(--text-xs);
  letter-spacing: 0.3px;
}

.input-row {
  display: flex;
  gap: 6px;
  align-items: stretch;
}
.input-row .form-input {
  flex: 1;
  min-width: 0;
}


/* Folder picker modal */
.picker-overlay {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.55);
}
.picker-modal {
  width: 100%;
  max-width: 460px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px 16px;
  background: var(--bg2);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  box-shadow: 0 24px 48px rgba(0, 0, 0, 0.45);
}
.picker-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.picker-title {
  color: var(--fg2);
  font-size: var(--text-sm);
  font-weight: 600;
}
.picker-help {
  color: var(--fg3);
  font-size: var(--text-xs);
  line-height: 1.45;
}
.picker-help strong {
  color: var(--fg2);
}
.picker-current-label,
.picker-new-label {
  color: var(--fg3);
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.3px;
}
.picker-new-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.picker-path {
  font-family: inherit;
  font-size: var(--text-xs);
  color: var(--accent);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 4px 6px;
  word-break: break-all;
}
.picker-toolbar {
  display: flex;
  gap: 6px;
}
.picker-list {
  list-style: none;
  margin: 0;
  padding: 4px;
  max-height: 240px;
  overflow-y: auto;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.picker-dir {
  width: 100%;
  text-align: left;
  background: transparent;
  border: none;
  border-radius: 4px;
  padding: 5px 8px;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}
.picker-dir:hover:not(:disabled) {
  background: var(--bg3);
}
.picker-dir:disabled {
  color: var(--fg3);
  cursor: not-allowed;
}
.picker-empty {
  padding: 5px 8px;
  color: var(--fg3);
  font-size: var(--text-xs);
}
.picker-new {
  display: flex;
  gap: 6px;
}
.picker-new .form-input {
  flex: 1;
  min-width: 0;
}
.picker-footer {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
}
.picker-select {
  font-size: var(--text-sm);
}

.btn-small {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-elev);
  border: 1px solid var(--border-strong);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 4px 8px;
  font-size: var(--text-xs);
  cursor: pointer;
  white-space: nowrap;
}
.btn-small:hover {
  background: var(--bg3);
}

.wizard-footer {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wizard-footer p { margin: 0; }
.wizard-footer .prompt-submit {
  width: 100%;
  padding: 10px;
  text-align: center;
}

.restarting-body {
  align-items: center;
  justify-content: center;
  min-height: 200px;
  text-align: center;
  gap: 16px;
}
.restart-recovery {
  display: grid;
  gap: 10px;
  margin-top: 4px;
}
.restart-recovery p {
  margin: 0;
  color: var(--fg3);
  font-size: var(--text-sm);
}
.restart-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}
.restart-actions button {
  min-height: var(--touch, 44px);
  padding: 8px 14px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font: inherit;
  cursor: pointer;
}
.restart-actions button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.restart-actions button:disabled,
.restart-actions button[aria-disabled="true"] {
  color: var(--fg3);
  cursor: progress;
}
.restarting-body .ciao-mark {
  width: 112px;
  height: 112px;
  color: var(--fg);
}

@media (max-width: 600px) {
  .login-body { padding: 16px; }
  .tour-list {
    grid-template-columns: 1fr;
  }
}
</style>
