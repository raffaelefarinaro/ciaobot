<template>
  <div class="login-page">
    <div class="login-shell">
      <!-- RESTARTING SCREEN -->
      <div v-if="isRestarting" class="login-body restarting-body">
        <p class="line line--banner">
          <Wordmark size="md" />
          <span class="banner-meta">// ciaobot is loading config ...</span>
        </p>
        <h2
          v-if="restartPortChange"
          ref="restartHeading"
          tabindex="-1"
          class="restart-heading"
        >Ciaobot is restarting on port {{ restartPortChange.port }}</h2>
        <h2
          v-else-if="restartUnknown"
          ref="restartHeading"
          tabindex="-1"
          class="restart-heading"
        >Ciaobot is restarting</h2>

        <template v-if="restartPortChange || restartUnknown">
          <p v-if="restartLoopback" class="line line--sys">
            If Ciaobot runs directly on this computer, open the local address on port {{ restartLoopback.port }}. If this page goes through a proxy or SSH tunnel, forward that to port {{ restartLoopback.port }} instead.
          </p>
          <p v-else-if="restartMediated" class="line line--sys">
            This page is served through {{ restartMediated.origin }}. If you use a proxy or SSH tunnel, point it at port {{ restartMediated.port }}, then reload this page.
          </p>
          <p v-else-if="restartDesktop" class="line line--sys">
            This app reconnects when the engine is ready.
          </p>
          <p v-else-if="restartUnknown && desktopClient" class="line line--sys">
            This app reconnects when the engine is ready.
          </p>
          <p v-else class="line line--sys">
            Open Ciaobot at its usual address. If you changed the port, use the new port; if this page goes through a proxy or SSH tunnel, forward it to the port you chose.
          </p>
          <p class="line line--sys">When it starts, log in with the password you just set.</p>
          <p v-if="!desktopClient" class="line line--sys">
            If it does not start, check the engine log in your Ciaobot workspace or start Ciaobot from a terminal.
          </p>
        </template>
        <template v-else>
          <p v-if="desktopClient" class="line line--sys">
            Setup saved. Ciaobot is starting in this app.
          </p>
          <p v-else class="line line--sys">
            Ciaobot is finishing setup and moving to the background service. Keep the terminal that started it open until it says setup is complete, then you can close it.
          </p>
          <p class="line line--sys">
            When it comes back, log in with the password you just set.
          </p>
        </template>

        <div v-if="!restartSlow && (restartDesktop || (!restartPortChange && !restartUnknown))" class="spinner-container">
          <span class="caret"></span>
        </div>
        <div v-if="restartLoopback" class="restart-changed" role="status">
          <a class="restart-open" :href="restartLoopback.href">Open local address on port {{ restartLoopback.port }}</a>
        </div>
        <div v-else-if="restartMediated" class="restart-changed" role="status">
          <div class="restart-actions">
            <button type="button" class="restart-reload" @click="reloadPage">Reload page</button>
          </div>
        </div>
        <div v-else-if="restartUnknown && !desktopClient" class="restart-changed" role="status">
          <div class="restart-actions">
            <button type="button" class="restart-reload" @click="reloadPage">Reload this page</button>
          </div>
        </div>
        <div v-if="restartSlow" class="restart-recovery" role="status">
          <p>Ciaobot has not come back yet. It may still be starting.</p>
          <div class="restart-actions">
            <button
              type="button"
              class="restart-recheck"
              :aria-disabled="restartChecking ? 'true' : undefined"
              @click="retryRestart"
            >{{ restartChecking ? 'Checking…' : 'Check again' }}</button>
            <button type="button" class="restart-reload" @click="reloadPage">Reload page</button>
          </div>
        </div>
      </div>

      <!-- SETUP WIZARD SCREEN -->
      <form v-else-if="isBootstrap" class="login-body setup-wizard" @submit.prevent="doFinish">
        <p class="line line--banner">
          <Wordmark size="md" />
          <span class="banner-meta">{{ desktopClient ? '// local setup' : '// tour + local setup' }}</span>
        </p>

        <section v-if="!desktopClient" class="setup-run-note" aria-label="First launch instructions">
          <span class="run-note-kicker">First launch from Terminal</span>
          <p>
            Keep the terminal that started Ciaobot open while you finish this setup. When setup completes, Ciaobot moves to the background service: you can close the terminal and keep using this tab.
          </p>
        </section>

        <section v-if="!desktopClient" class="setup-tour" aria-label="Ciaobot setup tour">
          <p class="tour-title">Your coding-agent subscription, with a real interface and memory.</p>
          <ul class="tour-list">
            <li>
              <strong>Bring your own backend.</strong>
              <span>Use Claude Code, Codex or opencode — opencode also reaches everything else, including local models.</span>
            </li>
            <li>
              <strong>Split your life into workspaces.</strong>
              <span>Keep personal, work, clients, and long-running areas separate.</span>
            </li>
            <li>
              <strong>Work by project.</strong>
              <span>Project files become durable context, so the assistant does not rediscover the same facts every turn.</span>
            </li>
            <li>
              <strong>Schedule routines.</strong>
              <span>Run workspace-specific chats when you want: reviews, briefs, checks, and maintenance.</span>
            </li>
            <li>
              <strong>Archive into a second brain.</strong>
              <span>Archive a chat and it remembers what should be: your preferences, the people and projects you mention. Notes are sorted by category, and you can change those categories any time after setup. Past Claude Code, OpenCode and Codex conversations are not imported on their own; ask Ciaobot to import them when you want them filed. Confident facts go into your notes, and anything uncertain waits on the Unsure list for you to accept.</span>
            </li>
            <li>
              <strong>Files, with history.</strong>
              <span>Create, preview, edit, and restore workspace files right from the UI.</span>
            </li>
          </ul>
        </section>

        <div class="form-group">
          <label for="setup-workspace">Workspace Folder</label>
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
              @click="openPicker()"
            >Browse…</button>
          </div>
          <span class="hint">Type a path, or press <strong>Browse…</strong> to pick an existing folder or
            create a new one. Either a brand-new folder or the notes folder you already have works —
            Ciaobot detects what's inside and keeps it safe: an empty folder gets a fresh second
            brain; existing notes stay where they are, and setup does not move or upload them.</span>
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
        </div>

        <div class="form-group">
          <label class="notes-choice"><input v-model="separateNotes" type="checkbox" :disabled="loading"> Use a separate existing notes folder</label>
          <template v-if="separateNotes">
            <label for="setup-notes-folder">Notes folder on the Ciaobot computer</label>
            <input id="setup-notes-folder" v-model="notesFolder" class="form-input" autocomplete="off" :disabled="loading" @change="inspectNotesFolder">
            <span class="hint">Application data and credentials stay in the Ciaobot folder. Notes stay in this existing folder; your cloud client manages any synchronization.</span>
            <span v-if="notesError" class="hint hint--warn" role="alert">{{ notesError }}</span>
            <span v-else-if="notesResolved" class="hint">Notes: {{ notesResolved }} · Ciaobot data: {{ workspace }}</span>
          </template>
        </div>

        <div class="form-group">
          <label>Workspaces Found</label>
          <div v-if="folderInspecting" class="hint">
            Checking the folder for existing workspaces…
          </div>
          <div v-else-if="detectedWorkspaces.length" class="detected-workspaces">
            <p class="hint">
              Found {{ detectedWorkspaces.length }} workspace{{ detectedWorkspaces.length === 1 ? '' : 's' }}
              already in this folder. Ciaobot will adopt them in place —
              no need to create one.
            </p>
            <ul class="workspace-chips" aria-label="Detected workspaces">
              <li
                v-for="name in detectedWorkspaces"
                :key="name"
                class="workspace-chip"
              >{{ name }}</li>
            </ul>
            <p class="hint hint--muted">
              You can rename or add more in Settings → Overview → All workspaces after setup.
            </p>
          </div>
          <template v-else>
            <label for="setup-workspace-name">Logical Workspace Name</label>
            <input
              id="setup-workspace-name"
              v-model="workspaceName"
              type="text"
              class="form-input"
              placeholder="personal"
              :disabled="loading"
            />
            <span class="hint">Choose the logical name for this folder — for example personal, work,
              journal, or a client. You can add more later in Settings → Overview → All workspaces.</span>
          </template>
        </div>



        <div class="form-group">
          <label for="setup-password">Dashboard Password</label>
          <input
            id="setup-password"
            v-model="password"
            type="password"
            class="form-input"
            placeholder="choose a password"
            autocomplete="new-password"
            required
            :disabled="loading"
          />
          <label for="setup-password-confirm">Confirm Password</label>
          <input
            id="setup-password-confirm"
            v-model="passwordConfirm"
            type="password"
            class="form-input"
            placeholder="type it again"
            autocomplete="new-password"
            required
            :disabled="loading"
          />
          <span class="hint">Ciaobot is password-protected: this is what you type to open it
            in a browser, and what another device needs to connect as a client. At least
            {{ minPasswordLength }} characters — you can change it later in Settings → Access & devices → PWA password.</span>
          <span v-if="passwordProblem" class="hint hint--warn">{{ passwordProblem }}</span>
        </div>

        <div class="form-group">
          <label>AI Provider Choice</label>
             <span class="hint">Choose the provider Ciaobot should use. You can add or switch providers later in Settings.</span>
          <div class="provider-choices">
            <label v-for="choice in providerChoices" :key="choice.value" class="choice-label">
              <input type="radio" v-model="provider" :value="choice.value" :disabled="loading" /> {{ choice.label }}
            </label>
          </div>
        </div>

        <div v-if="setupStatus?.providers?.[provider]" class="provider-status-card">
          <div class="status-header">
            <span
              class="badge"
              :class="providerInstalling ? 'badge--progress' : setupStatus.providers[provider].ok ? 'badge--success' : 'badge--error'"
            >
              {{ providerBadgeLabel }}
            </span>
            <span class="provider-detail">{{ setupStatus.providers[provider].detail }}</span>
          </div>

          <p v-if="providerInstalling" class="hint">
            Ciaobot is setting up this provider's adapter in the background. The badge turns green
            when it is ready; this check refreshes on its own.
          </p>
          <div v-else-if="!setupStatus.providers[provider].ok" class="command-box">
            <p class="hint">{{ providerInstruction }}</p>
            <div class="command-row">
              <code>{{ setupStatus.providers[provider].command }}</code>
              <button
                class="btn-small"
                type="button"
                :disabled="loading"
                @click="copyCommand(setupStatus.providers[provider].command || '')"
              >
                {{ copyLabel(setupStatus.providers[provider].command || '') }}
              </button>
              <HostTerminalButton
                v-if="setupStatus.providers[provider].terminal_action"
                :action="setupStatus.providers[provider].terminal_action"
                variant="small"
              />
            </div>
            <!-- The CLI installer drops `claude` in ~/.local/bin, which a
                 default macOS PATH does not include, so the very next command
                 still fails with "command not found". Offer the PATH line as a
                 second copyable step rather than as prose nobody can run. -->
            <template v-if="setupStatus.providers[provider].path_command">
              <p class="hint">Then make it findable in new terminals:</p>
              <div class="command-row">
                <code>{{ setupStatus.providers[provider].path_command }}</code>
                <button
                  class="btn-small"
                  type="button"
                  :disabled="loading"
                  @click="copyCommand(setupStatus.providers[provider].path_command || '')"
                >
                  {{ copyLabel(setupStatus.providers[provider].path_command || '') }}
                </button>
              </div>
            </template>
            <p v-if="setupStatus.providers[provider].install_url" class="hint">
              Other ways to install (Homebrew, WinGet, Linux packages):
              <a
                class="install-link"
                :href="setupStatus.providers[provider].install_url"
                target="_blank"
                rel="noopener noreferrer"
              >installation guide ↗</a>
            </p>
            <p v-if="setupStatus.providers[provider].auth === 'not_installed'" class="hint">
              This check refreshes on its own — finish the install in a terminal and
              the badge above turns green.
            </p>
          </div>
        </div>

        <div v-if="!setupStatus?.providers?.[provider]?.ok" class="form-group defer-provider">
          <label class="choice-label">
            <input
              id="setup-defer-provider"
              type="checkbox"
              v-model="deferProvider"
              :disabled="loading"
            />
            Set up a provider later in Settings
          </label>
          <span class="hint">
            Ciaobot cannot answer chats until a provider is connected. Finishing now does not
            install or sign in to one.
          </span>
        </div>

        <div class="advanced-section">
          <button
            id="setup-advanced-toggle"
            type="button"
            class="advanced-toggle"
            :aria-expanded="advancedOpen"
            :disabled="loading"
            @click="advancedOpen = !advancedOpen"
          >
            <span class="advanced-caret">{{ advancedOpen ? '▾' : '▸' }}</span> Advanced
          </button>
          <div v-if="advancedOpen" class="advanced-options">
            <div class="form-grid">
              <div class="form-group">
                <label for="setup-port">Port</label>
                <input
                  id="setup-port"
                  v-model.number="port"
                  type="number"
                  class="form-input"
                  placeholder="8443"
                  required
                  min="1"
                  max="65535"
                  step="1"
                  inputmode="numeric"
                  :aria-invalid="!portReady ? 'true' : undefined"
                  aria-describedby="setup-port-hint"
                  :disabled="loading"
                  @input="portEdited = true"
                />
                <span
                  id="setup-port-hint"
                  class="hint"
                  :class="{ 'hint--warn': !portReady }"
                >{{ portProblem || 'Ports 1–1023 usually need administrator rights. Choose 1024–65535 unless Ciaobot can bind the lower port.' }}</span>
              </div>
              <div class="form-group">
                <label for="setup-python">Python Path (Optional)</label>
                <input
                  id="setup-python"
                  v-model="python"
                  type="text"
                  class="form-input"
                  placeholder="blank for default"
                  :disabled="loading"
                />
              </div>
            </div>
          </div>
        </div>

        <div class="wizard-footer">
          <button
            class="prompt-submit btn-primary"
            :disabled="!canFinish || loading"
            type="submit"
          >
            {{ loading ? 'Configuring...' : 'Finish Setup' }}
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
            aria-label="Choose workspace folder"
          >
            <div class="picker-head">
              <span class="picker-title">Choose Workspace Folder</span>
              <span class="picker-help">
                Click a folder below to open it, or create one at the bottom. Nothing is
                selected until you press <strong>Use this folder</strong>.
              </span>
              <span class="picker-current-label">Currently viewing</span>
              <code class="picker-path">{{ pickerDisplayPath || '…' }}</code>
            </div>
            <div class="picker-toolbar">
              <button
                type="button"
                class="btn-small"
                :disabled="!pickerParent || pickerLoading"
                @click="loadPickerDirs(pickerParent!)"
              >↑ Up</button>
              <button
                type="button"
                class="btn-small"
                :disabled="pickerLoading"
                @click="loadPickerDirs()"
              >~ Home</button>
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
                No subfolders here — create one below, or use this folder as it is.
              </li>
            </ul>
            <div class="picker-new-block">
              <span class="picker-new-label">Or create a new folder here</span>
              <div class="picker-new">
                <input
                  v-model="newFolderName"
                  type="text"
                  class="form-input"
                  placeholder="e.g. ciaobot"
                  :disabled="pickerLoading"
                  @keydown.enter.prevent="createPickerFolder"
                />
                <button
                  type="button"
                  class="btn-small"
                  :disabled="!newFolderName.trim() || pickerLoading"
                  @click="createPickerFolder"
                >Create folder</button>
              </div>
            </div>
            <p v-if="pickerError" class="line line--error">
              <span class="prompt prompt--err">!</span>{{ pickerError }}
            </p>
            <div class="picker-footer">
              <button type="button" class="btn-small" @click="closePicker">Cancel</button>
              <button
                type="button"
                class="prompt-submit picker-select"
                :disabled="!pickerPath || pickerLoading"
                @click="selectPickerFolder"
              >Use this folder{{ pickerFolderName ? `: ${pickerFolderName}` : '' }}</button>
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
        <h1 class="login-title">Enter your password</h1>
        <p class="login-lede">Enter your Ciaobot password. The installer picks one for you; you can change it in Settings.</p>
        <label class="login-label" for="login-token">Password</label>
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
          >{{ loading ? 'Logging in…' : 'Log in' }}</button>
        </div>
        <p v-if="error" id="login-error" class="login-error" role="alert">{{ error }}</p>
        <div v-if="onHost" class="login-host">
          <button type="button" class="login-host-signin" :aria-disabled="hostSignInBusy ? 'true' : undefined" @click="hostSignIn">
            {{ hostSignInBusy ? 'Opening…' : 'Sign in on this computer' }}
          </button>
          <p class="login-host-status" role="status" aria-live="polite">{{ hostSignInStatus }}<template v-if="hostSignInFallback"> <code class="login-host-command">ciao setup-url --workspace ~/Ciaobot</code> If your Ciaobot folder is somewhere else, put its path after --workspace.</template></p>
        </div>
        <a
          class="login-help"
          :href="PASSWORD_HELP_URL"
          target="_blank"
          rel="noopener"
        >Forgot your password?</a>
      </form>
    </div>
  </div>
</template>

<script setup lang="ts">
import Wordmark from './Wordmark.vue'
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue'
import { useAuthStore } from '../stores/auth'
import type { SetupStatus } from '../lib/types'
import { errorMessage } from '../lib/errorMessage'
import { api } from '../lib/api'
import { isHostOrigin } from '../lib/hostOrigin'
import { isDesktopClient } from '../lib/pwaPlatform'
import { setupPortDestination, isValidSetupPort, type SetupPortDestination } from '../lib/setupRestart'
import { writeClipboard } from '../lib/codeCopy'
import HostTerminalButton from './HostTerminalButton.vue'

const auth = useAuthStore()
const token = ref('')
const error = ref('')
const loading = ref(false)
const desktopClient = isDesktopClient()

// Setup Wizard states
const isBootstrap = ref(false)
const bootstrapLoading = ref(true)
const setupStatus = ref<SetupStatus | null>(null)
const workspace = ref('~/Ciaobot')
const port = ref(8443)
const portEdited = ref(false)
// The last valid engine port a setup-status answer reported. A malformed later
// answer must not erase it: without a port the restart screen can only give
// generic guidance, never pretend the old origin is still the engine.
const enginePort = ref<number | null>(null)
const chosenPort = computed(() => Number(port.value))
const portReady = computed(() => isValidSetupPort(chosenPort.value))
const portProblem = computed(() => portReady.value ? '' : 'Use a whole number from 1 to 65535.')
function applySetupStatus(status: SetupStatus) {
  setupStatus.value = status
  if (!isValidSetupPort(status.port)) return
  enginePort.value = status.port
  // Only prefill the field until the person edits it; a later probe must not
  // overwrite their choice.
  if (!portEdited.value) port.value = status.port
}
const python = ref('')
const provider = ref('claude')
const deferProvider = ref(false)
// Password protection is not optional (server-side too: /api/setup/finish
// rejects a setup without one), so the wizard asks for it up front instead of
// hiding a toggle under Advanced.
const minPasswordLength = 4

// The website's answer to "where is my password": it lives in the host's
// workspace .env. The login page links here because the person locked out is
// exactly the one who cannot ask Ciaobot.
const PASSWORD_HELP_URL = 'https://www.raffaelefarinaro.com/ciaobot/#password'

// The server answers a wrong password with a bare "invalid token"; say what
// happened in the words the page uses.
function loginErrorMessage(e: unknown): string {
  const status = (e as { status?: number } | null)?.status
  if (status === 401) return 'That password did not work. Check it and try again.'
  if (status === 429) return 'Too many tries. Wait a minute, then try again.'
  return 'Could not reach Ciaobot. Check that it is running on the host computer.'
}
const password = ref('')
const passwordConfirm = ref('')
const passwordProblem = computed(() => {
  const value = password.value
  if (!value) return ''
  if (value.length < minPasswordLength) {
    return `Use at least ${minPasswordLength} characters.`
  }
  if (passwordConfirm.value && passwordConfirm.value !== value) {
    return 'The two passwords do not match.'
  }
  return ''
})
const passwordReady = computed(
  () => password.value.length >= minPasswordLength && passwordConfirm.value === password.value,
)
const isRestarting = ref(false)
const restartSlow = ref(false)
const restartChecking = ref(false)
const restartDestination = ref<SetupPortDestination | null>(null)
const restartHeading = ref<HTMLElement | null>(null)
const restartUnknown = computed(() => {
  const destination = restartDestination.value
  return destination?.kind === 'unknown' ? destination : null
})
const restartPortChange = computed(() => {
  const destination = restartDestination.value
  return destination && (destination.kind === 'loopback' || destination.kind === 'mediated' || destination.kind === 'desktop')
    ? destination
    : null
})
const restartLoopback = computed(() => {
  const destination = restartDestination.value
  return destination?.kind === 'loopback' ? destination : null
})
const restartMediated = computed(() => {
  const destination = restartDestination.value
  return destination?.kind === 'mediated' ? destination : null
})
const restartDesktop = computed(() => {
  const destination = restartDestination.value
  return destination?.kind === 'desktop' ? destination : null
})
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
const copyStatus = ref('')
// Which command the status belongs to: the install step can show two copy
// buttons, and a shared status would report "Copied!" on both.
const copiedCommand = ref('')
let copyTimer: ReturnType<typeof setTimeout> | null = null
const advancedOpen = ref(false)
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
    if (id === notesInspection) notesError.value = errorMessage(e, 'Could not inspect the notes folder.')
  }
}
watch([notesFolder, workspace, separateNotes], () => { notesInspection++; notesResolved.value = ''; notesIdentity.value = ''; notesError.value = '' })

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
  const path = rawPath.trim()
  if (!path) {
    detectedWorkspaces.value = []
    cloudSyncWarning.value = ''
    macosAccessNote.value = ''
    folderInspecting.value = false
    return
  }
  const token = ++inspectToken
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

async function openPicker() {
  pickerOpen.value = true
  pickerPath.value = ''
  pickerDisplayPath.value = ''
  pickerParent.value = null
  pickerDirs.value = []
  pickerError.value = ''
  newFolderName.value = ''
  pickerLoading.value = true
  try {
    const current = workspace.value.trim()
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
    pickerError.value = errorMessage(e, 'failed to list folder')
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
    pickerError.value = errorMessage(e, 'failed to list folder')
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
    pickerError.value = errorMessage(e, 'failed to create folder')
  } finally {
    pickerLoading.value = false
  }
}

function selectPickerFolder() {
  if (!pickerPath.value) return
  workspace.value = pickerPath.value
  pickerOpen.value = false
}

function closePicker() {
  pickerOpen.value = false
}

const providerInstruction = computed(() => {
  const status = setupStatus.value?.providers?.[provider.value]
  if (status?.auth === 'not_installed') {
    return status.app_path
      ? 'The desktop app is installed, but Ciaobot drives the CLI. Install it in your Terminal:'
      : 'Not installed yet. Run this in your Terminal to install it:'
  }
  return 'To authorize, run this command in your Terminal:'
})

// Claude Code and opencode are always offered. Codex joins them only when the
// server reports an existing CLI (anything but `not_installed`) for it, so the
// wizard never sends someone to install a runtime they do not have.
const providerChoices = computed(() => {
  const choices = [
    { value: 'claude', label: 'Claude Code' },
    { value: 'opencode', label: 'opencode' },
  ]
  const codex = setupStatus.value?.providers?.codex
  if (codex?.state && codex.state !== 'not_installed') {
    choices.push({ value: 'codex', label: 'Codex' })
  }
  return choices
})

const providerInstalling = computed(
  () => !!setupStatus.value?.providers?.[provider.value]?.installing,
)

// A poll can report a provider that was offered a moment ago as absent. Never
// keep a selection the current status does not describe; the wizard would
// otherwise send a provider the server no longer reports.
watch(providerChoices, (choices) => {
  if (!choices.some((choice) => choice.value === provider.value)) {
    provider.value = 'claude'
  }
})

const providerBadgeLabel = computed(() => {
  const status = setupStatus.value?.providers?.[provider.value]
  if (status?.installing) return '[..] Setting up'
  if (status?.ok) return '[ok] Ready'
  if (status?.auth === 'not_installed') return '[!] Not Installed'
  return '[!] Not Configured'
})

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
      'A signed-in Ciaobot tab is opening in your default browser. Then choose a new password in Settings → Access & devices → PWA password.'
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
    applySetupStatus(status)
    isBootstrap.value = !!status.bootstrap
  } catch {
    isBootstrap.value = false
  }
}

const canFinish = computed(() => {
  if (!workspace.value.trim()) {
    return false
  }
  if (!portReady.value) {
    return false
  }
  if (!passwordReady.value) {
    return false
  }
  if (separateNotes.value && (!notesResolved.value || !notesIdentity.value)) return false
  const currentProvider = provider.value
  const providerOk = setupStatus.value?.providers?.[currentProvider]?.ok
  if (!providerOk && !deferProvider.value) {
    return false
  }
  return true
})

async function copyCommand(text: string) {
  const copied = await writeClipboard(text)
  copiedCommand.value = text
  copyStatus.value = copied ? 'Copied!' : 'Failed'
  // One timer, re-armed: an earlier button's pending revert would otherwise
  // clear the status of the button just pressed.
  if (copyTimer !== null) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    copyStatus.value = ''
    copiedCommand.value = ''
    copyTimer = null
  }, 2000)
}

function copyLabel(text: string) {
  return copyStatus.value && copiedCommand.value === text ? copyStatus.value : 'Copy'
}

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
      // onboarding agent.
      python: python.value || undefined,
      password: password.value,
      provider: provider.value,
      restart: true,
    }
    // Never post the visible default as a silent port change. Omit `port`
    // when setup status never supplied a valid engine port and the person did
    // not edit the field; the server then keeps `config.pwa_port`. A known
    // engine port or an explicit edit is sent as the chosen port.
    if (portEdited.value || enginePort.value !== null) {
      finishBody.port = chosenPort.value
    }
    if (sendName) {
      finishBody.workspace_name = workspaceName.value.trim() || 'personal'
    }
    if (separateNotes.value) {
      finishBody.notes_folder = notesFolder.value.trim()
      finishBody.notes_resolved = notesResolved.value
      finishBody.notes_identity = notesIdentity.value
    }
    const destination = setupPortDestination({
      desktop: desktopClient,
      origin: window.location.origin,
      enginePort: enginePort.value,
      selectedPort: chosenPort.value,
    })
    await api.post('/api/setup/finish', finishBody)
    stopRestartPoll()
    restartDestination.value = destination
    isRestarting.value = true
    if (pollInterval) {
      clearInterval(pollInterval)
      pollInterval = null
    }
    // A changed port moves the engine to an origin this page cannot probe
    // cross-origin. Loopback and desktop get an explicit destination; a
    // mediated (proxy/tunnel) page gets the port to forward and a reload.
    if (destination.kind === 'unchanged') {
      startRestartPoll()
    } else {
      await nextTick()
      restartHeading.value?.focus()
    }
  } catch (e) {
    error.value = errorMessage(e, 'setup finish failed')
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
    return payload?.bootstrap === false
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
    setupStatus.value = null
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
    setupStatus.value = null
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
          applySetupStatus(status)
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
  bootstrapLoading.value = true
  try {
    await fetchSetupStatus()
    if (isBootstrap.value) {
      inspectWorkspaceFolder(workspace.value || '')
    }
  } finally {
    bootstrapLoading.value = false
  }
})

onUnmounted(() => {
  stopHostSignInPoll()
  stopRestartPoll()
  if (pollInterval) {
    clearInterval(pollInterval)
    pollInterval = null
  }
  if (copyTimer !== null) {
    clearTimeout(copyTimer)
    copyTimer = null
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
.notes-choice { display: flex; align-items: center; gap: 8px; min-height: 44px; cursor: pointer; }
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
.hint--muted {
  opacity: 0.75;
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

.vault-derived-hint code {
  color: var(--fg2);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 5px;
  font-family: inherit;
  font-size: var(--text-xs);
  word-break: break-all;
}
.link-btn {
  background: none;
  border: none;
  padding: 0;
  margin-left: 6px;
  color: var(--accent);
  font-family: inherit;
  font-size: var(--text-xs);
  text-decoration: underline;
  cursor: pointer;
}
.link-btn:disabled {
  color: var(--fg3);
  cursor: not-allowed;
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

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.advanced-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.advanced-toggle {
  align-self: flex-start;
  display: flex;
  align-items: center;
  gap: 6px;
  background: none;
  border: none;
  padding: 0;
  color: var(--fg3);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
  cursor: pointer;
}
.advanced-toggle:hover:not(:disabled) {
  color: var(--fg2);
}
.advanced-toggle:disabled {
  cursor: not-allowed;
}
.advanced-caret {
  color: var(--accent);
}

.advanced-options {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.provider-choices {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  margin-top: 4px;
}
.choice-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-sm);
  color: var(--fg2);
  cursor: pointer;
}

.provider-status-card {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 12px;
  margin-top: 4px;
  font-size: var(--text-sm);
}

.status-header {
  display: flex;
  align-items: center;
  gap: 10px;
}

.badge {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: var(--text-xs);
  font-weight: 700;
  text-transform: uppercase;
}
.badge--success {
  background: rgba(46, 204, 113, 0.15);
  color: var(--success);
  border: 1px solid rgba(46, 204, 113, 0.3);
}
.badge--error {
  background: rgba(231, 76, 60, 0.15);
  color: var(--error-text);
  border: 1px solid rgba(231, 76, 60, 0.3);
}
.badge--progress {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--accent);
  border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
}

.provider-detail {
  color: var(--fg2);
  font-size: var(--text-xs);
}

.command-box {
  background: var(--bg3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.command-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.install-link {
  color: var(--accent);
}

.command-row code {
  font-family: monospace;
  font-size: var(--text-xs);
  color: var(--accent);
  background: var(--bg2);
  padding: 4px 6px;
  border-radius: 4px;
  word-break: break-all;
  flex: 1;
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

.checkbox-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.wizard-footer {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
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
.restart-heading {
  margin: 0;
  color: var(--fg);
  font: 600 calc(18px * var(--font-scale)) var(--font);
  text-align: center;
}
.restart-heading:focus,
.restart-heading:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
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
.restart-changed {
  display: grid;
  gap: 10px;
  justify-items: center;
  margin-top: 4px;
}
.restart-changed p {
  margin: 0;
  color: var(--fg3);
  font-size: var(--text-sm);
}
.restart-open {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: var(--touch, 44px);
  padding: 8px 14px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  color: var(--fg);
  font: inherit;
  text-decoration: none;
}
.restart-open:hover {
  border-color: var(--fg2);
}
.restart-open:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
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
.spinner-container {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 40px;
}

@media (min-width: 769px) {
  .prompt-input { font-size: var(--text-base); }
}

@media (max-width: 600px) {
  .login-body { padding: 16px; }
  .tour-list {
    grid-template-columns: 1fr;
  }
  .form-grid {
    grid-template-columns: 1fr;
    gap: 8px;
  }
}
</style>
