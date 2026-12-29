<template>
  <section id="settings-server-recovery" class="card server-recovery" aria-labelledby="server-recovery-title">
    <div class="settings-card-header settings-card-header--split">
      <div>
        <h2 id="server-recovery-title" class="section-title">{{ t('Portable backup and recovery') }}</h2>
        <p class="hint">
          {{ t('Download one encrypted file of this install, or restore one into a new folder.') }}
        </p>
      </div>
      <div v-if="status && status.supported" class="settings-card-header-actions recovery-header-actions">
        <button
          type="button"
          class="btn-secondary btn-small"
          :disabled="loading"
          :aria-busy="loading ? 'true' : undefined"
          @click="load()"
        >{{ loading ? t('Checking…') : t('Check again') }}</button>
      </div>
    </div>

    <SkeletonLoader v-if="showSkeleton" :label="t('Checking backup status')" variant="custom">
      <div class="recovery-skeleton" data-sk-server-recovery>
        <div class="recovery-scope">
          <span class="sk-line sk-line--sub" style="width: 86%"></span>
          <span class="sk-line sk-line--sub" style="width: 54%"></span>
          <span class="sk-line sk-line--sub" style="width: 64px"></span>
        </div>
        <div class="recovery-section">
          <span class="sk-line sk-line--title" style="width: 168px"></span>
          <span class="sk-line sk-line--sub" style="width: 72%"></span>
          <div class="recovery-fields">
            <div class="settings-field">
              <span class="ws-label"><span class="sk-line sk-line--label"></span></span>
              <span class="sk-input"></span>
            </div>
            <div class="settings-field">
              <span class="ws-label"><span class="sk-line sk-line--label"></span></span>
              <span class="sk-input"></span>
            </div>
          </div>
          <span class="sk-line sk-line--sub" style="width: 76%"></span>
          <div class="action-row settings-actions">
            <span class="sk-btn"></span>
          </div>
        </div>
        <div class="recovery-section">
          <span class="sk-line sk-line--title" style="width: 144px"></span>
          <span class="sk-line sk-line--sub" style="width: 64%"></span>
          <div class="recovery-fields">
            <div class="settings-field">
              <span class="ws-label"><span class="sk-line sk-line--label"></span></span>
              <span class="sk-input"></span>
            </div>
            <div class="settings-field">
              <span class="ws-label"><span class="sk-line sk-line--label"></span></span>
              <span class="sk-input"></span>
            </div>
          </div>
          <span class="sk-line sk-line--sub" style="width: 70%"></span>
          <div class="action-row settings-actions">
            <span class="sk-btn"></span>
          </div>
        </div>
      </div>
    </SkeletonLoader>

    <template v-else-if="loadError && !status">
      <p class="action-result action-result--error" role="alert">
        {{ t('Could not read the backup status:') }} {{ loadError }}
      </p>
      <div class="action-row settings-actions recovery-actions">
        <button type="button" class="btn-secondary btn-small" :disabled="loading" @click="load()">
          {{ loading ? t('Checking…') : t('Check again') }}
        </button>
      </div>
    </template>

    <template v-else-if="status && !status.supported">
      <p class="action-result" role="status">{{ t('Portable backup is not available on this server.') }}</p>
    </template>

    <template v-else-if="status">
      <p v-if="loadError" class="hint hint--warn" role="alert">
        {{ t('Could not refresh: {error}. Showing the last known status.').replace('{error}', () => loadError) }}
        <button type="button" class="set-link" :disabled="loading" @click="load()">
          {{ loading ? t('Checking…') : t('Check again') }}
        </button>
      </p>

      <p v-if="status.busy" class="recovery-warning" role="status">{{ busyText }}</p>

      <div class="recovery-scope">
        <p class="hint">
          {{ t('Includes notes, chat history and logs, workspace assets and settings. Secrets pasted into notes or chats remain in the backup.') }}
        </p>
        <button
          type="button"
          class="set-link recovery-details-toggle"
          :aria-expanded="advancedOpen ? 'true' : 'false'"
          aria-controls="server-recovery-advanced"
          @click="advancedOpen = !advancedOpen"
        >{{ advancedOpen ? t('Hide details') : t('Details') }}</button>
        <div v-if="advancedOpen" id="server-recovery-advanced" class="recovery-advanced">
          <p><strong>{{ t('Included:') }}</strong> {{ t('Notes, chat history, Ciaobot logs, separate vaults, workspace assets, archived workspaces and safe install state.') }}</p>
          <p><strong>{{ t('Not included:') }}</strong> {{ t('Provider credentials and native provider sessions, .env files, secrets, caches, dependency trees and temporary files.') }}</p>
          <p class="hint hint--compact">{{ t('Symlinks are never followed. A backup starts only when chats, schedules and updates are idle.') }}</p>
        </div>
      </div>

      <!-- Create a portable backup -->
      <section class="recovery-section" aria-labelledby="server-recovery-backup-title">
        <h3 id="server-recovery-backup-title" class="subsection-title">{{ t('Back up this install') }}</h3>
        <p id="server-recovery-backup-hint" class="hint">
          {{ t('Use a password with at least {count} characters. Without it, this backup cannot be recovered.').replace('{count}', String(status.min_password_chars)) }}
        </p>
        <form class="recovery-form" novalidate @submit.prevent="downloadBackup">
          <div class="recovery-fields">
            <label class="settings-field">
              <span class="ws-label">{{ t('Backup password') }}</span>
              <input
                v-model="backupPassword"
                type="password"
                name="backup-password"
                class="routine-input"
                autocomplete="new-password"
                spellcheck="false"
                :minlength="status.min_password_chars"
                :maxlength="status.max_password_chars"
                aria-describedby="server-recovery-backup-hint"
                :disabled="backupPending || status.busy"
              />
            </label>
            <label class="settings-field">
              <span class="ws-label">{{ t('Repeat password') }}</span>
              <input
                v-model="backupPasswordRepeat"
                type="password"
                name="backup-password-repeat"
                class="routine-input"
                autocomplete="new-password"
                spellcheck="false"
                :minlength="status.min_password_chars"
                :maxlength="status.max_password_chars"
                aria-describedby="server-recovery-backup-hint"
                :aria-invalid="backupPasswordMismatch ? 'true' : undefined"
                :disabled="backupPending || status.busy"
              />
            </label>
          </div>
          <p v-if="backupPasswordMismatch" class="recovery-field-note" role="status">
            {{ t('Passwords do not match.') }}
          </p>
          <label class="recovery-confirm">
            <input v-model="backupConfirm" type="checkbox" class="settings-checkbox" :disabled="backupPending || status.busy" />
            <span>{{ t('I understand this file contains my private notes, chat history, logs and settings, encrypted with this password.') }}</span>
          </label>
          <div class="action-row settings-actions recovery-actions">
            <button
              type="submit"
              class="btn-primary btn-small"
              :disabled="!canBackup"
              :aria-busy="backupPending ? 'true' : undefined"
            >{{ backupPending ? t('Creating backup…') : t('Download encrypted backup') }}</button>
          </div>
        </form>
        <p v-if="backupResult" class="action-result" role="status">{{ backupResult }}</p>
        <p v-if="backupError" class="action-result action-result--error" role="alert">{{ backupError }}</p>
      </section>

      <!-- Restore into a fresh separate folder -->
      <section class="recovery-section" aria-labelledby="server-recovery-restore-title">
        <h3 id="server-recovery-restore-title" class="subsection-title">{{ t('Restore a backup') }}</h3>
        <p id="server-recovery-restore-hint" class="hint">
          {{ t('Restores into a new folder outside this workspace:') }}
          <code class="recovery-path">{{ status.restore_root }}</code>
        </p>
        <form class="recovery-form" novalidate @submit.prevent="restore">
          <div class="recovery-fields">
            <label class="settings-field">
              <span class="ws-label">{{ t('Backup file') }}</span>
              <input
                ref="fileInput"
                type="file"
                class="recovery-file"
                accept=".ciaobak,application/octet-stream"
                aria-describedby="server-recovery-restore-hint"
                :disabled="restorePending"
                @change="onFileChange"
              />
            </label>
            <label class="settings-field">
              <span class="ws-label">{{ t('Backup password') }}</span>
              <input
                v-model="restorePassword"
                type="password"
                name="restore-password"
                class="routine-input"
                autocomplete="current-password"
                spellcheck="false"
                :minlength="status.min_password_chars"
                :maxlength="status.max_password_chars"
                aria-describedby="server-recovery-restore-hint"
                :disabled="restorePending"
              />
            </label>
          </div>
          <label class="recovery-confirm">
            <input v-model="restoreConfirm" type="checkbox" class="settings-checkbox" :disabled="restorePending" />
            <span>{{ t('I understand restore creates a separate folder and leaves this workspace unchanged.') }}</span>
          </label>
          <div class="action-row settings-actions recovery-actions">
            <button
              type="submit"
              class="btn-secondary btn-small"
              :disabled="!canRestore"
              :aria-busy="restorePending ? 'true' : undefined"
            >{{ restorePending ? t('Restoring…') : t('Restore to a new folder') }}</button>
          </div>
        </form>
        <p v-if="restoreError" class="action-result action-result--error" role="alert">{{ restoreError }}</p>
        <div v-if="restoreResult" class="recovery-result" role="status">
          <h4 class="recovery-result-title">{{ t('Backup restored to a new folder') }}</h4>
          <p class="hint hint--compact">
            <code class="recovery-path">{{ restoreResult.restored_to }}</code>
          </p>
          <p class="hint hint--compact">
            {{ t('{files} files, {size}.').replace('{files}', String(restoreResult.file_count)).replace('{size}', formatBytes(restoreResult.total_bytes)) }}
          </p>
          <ol class="recovery-steps">
            <li v-for="(step, index) in restoreResult.steps" :key="index">{{ step }}</li>
          </ol>
          <details class="recovery-guide">
            <summary>{{ t('Cutover guide') }}</summary>
            <pre tabindex="0" :aria-label="t('Cutover guide')">{{ restoreResult.guide }}</pre>
            <div class="action-row settings-actions recovery-actions">
              <button type="button" class="btn-secondary btn-small" @click="copyGuide">
                {{ guideCopied ? t('Copied') : t('Copy cutover guide') }}
              </button>
            </div>
          </details>
        </div>
      </section>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { t } from '../../i18n'
import { api } from '../../lib/api'
import { writeClipboard } from '../../lib/codeCopy'
import { apiErrorMessage, errorMessage } from '../../lib/errorMessage'
import { isIos, isIosClient, isIpadDesktopMode } from '../../lib/pwaPlatform'
import SkeletonLoader from '../SkeletonLoader.vue'

interface RecoveryStatus {
  supported: boolean
  busy: boolean
  busy_reason: string
  restore_root: string
  min_password_chars: number
  max_password_chars: number
  max_archive_bytes: number
  backup_suffix: string
}

interface RestoreResult {
  restore_id: string
  restored_to: string
  file_count: number
  total_bytes: number
  steps: string[]
  guide: string
}

interface ShareNavigator {
  share?: (data: { files: File[]; title?: string }) => Promise<void>
  canShare?: (data?: { files?: File[] }) => boolean
}

const BACKUP_ROUTE = '/api/local/server-recovery/backup'
const RESTORE_ROUTE = '/api/local/server-recovery/restore'

const status = ref<RecoveryStatus | null>(null)
const loaded = ref(false)
const loading = ref(false)
const loadError = ref('')
const advancedOpen = ref(!narrowViewport())

const backupPassword = ref('')
const backupPasswordRepeat = ref('')
const backupConfirm = ref(false)
const backupPending = ref(false)
const backupResult = ref('')
const backupError = ref('')

const restorePassword = ref('')
const restoreConfirm = ref(false)
const restoreFile = ref<File | null>(null)
const restorePending = ref(false)
const restoreError = ref('')
const restoreResult = ref<RestoreResult | null>(null)
const guideCopied = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
let copyTimer: ReturnType<typeof setTimeout> | null = null

const objectUrls = new Set<string>()
const revokeTimers = new Set<ReturnType<typeof setTimeout>>()

function narrowViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(max-width: 720px)').matches
  } catch {
    return false
  }
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback
}

function readStatus(value: unknown): RecoveryStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.supported !== 'boolean') return null
  if (raw.supported && typeof raw.busy !== 'boolean') return null
  if (raw.supported && typeof raw.restore_root !== 'string') return null
  if (!raw.supported && raw.restore_root !== undefined && typeof raw.restore_root !== 'string') return null
  const min = positiveInteger(raw.min_password_chars, 12)
  const max = Math.max(min, positiveInteger(raw.max_password_chars, 512))
  const suffix = typeof raw.backup_suffix === 'string' && /^\.[A-Za-z0-9.]+$/.test(raw.backup_suffix)
    ? raw.backup_suffix
    : '.ciaobak'
  return {
    supported: raw.supported,
    busy: raw.busy === true,
    busy_reason: typeof raw.busy_reason === 'string' ? raw.busy_reason : '',
    restore_root: typeof raw.restore_root === 'string' ? raw.restore_root : '',
    min_password_chars: min,
    max_password_chars: max,
    max_archive_bytes: positiveInteger(raw.max_archive_bytes, 500 * 1024 * 1024),
    backup_suffix: suffix,
  }
}

const showSkeleton = computed(() => !loaded.value || (loading.value && !status.value))

const busyText = computed(() => {
  const reason = status.value?.busy_reason?.trim()
  return reason
    ? t('Ciaobot is busy: {reason}. Wait until it is idle to back up.').replace('{reason}', () => reason)
    : t('Ciaobot is busy. Wait until it is idle to back up.')
})

const backupPasswordMismatch = computed(() => (
  backupPasswordRepeat.value.length > 0 && backupPassword.value !== backupPasswordRepeat.value
))

const canBackup = computed(() => {
  const current = status.value
  if (!current || !current.supported || current.busy || backupPending.value) return false
  const password = backupPassword.value
  return (
    backupConfirm.value &&
    password.length >= current.min_password_chars &&
    password.length <= current.max_password_chars &&
    password === backupPasswordRepeat.value
  )
})

const canRestore = computed(() => {
  const current = status.value
  if (!current || !current.supported || restorePending.value) return false
  const password = restorePassword.value
  return (
    restoreConfirm.value &&
    !!restoreFile.value &&
    password.length >= current.min_password_chars &&
    password.length <= current.max_password_chars
  )
})

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function load(): Promise<void> {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const next = readStatus(await api.get<RecoveryStatus>('/api/local/server-recovery/status'))
    if (!next) throw new Error(t('the route answered with a status this page cannot read'))
    status.value = next
  } catch (err) {
    loadError.value = errorMessage(err, t('the request failed'))
  } finally {
    loaded.value = true
    loading.value = false
  }
}

function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement | null
  restoreFile.value = input?.files?.[0] ?? null
  restoreError.value = ''
}

function filenameFromDisposition(header: string | null): string {
  if (!header) return ''
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header)
  let name = ''
  if (extended?.[1]) {
    try {
      name = decodeURIComponent(extended[1].trim())
    } catch {
      name = extended[1].trim()
    }
  } else if (plain?.[1]) {
    name = plain[1].trim()
  }
  name = name.split(/[\\/]/).pop() || ''
  return stripControlChars(name).trim()
}

function stripControlChars(value: string): string {
  let clean = ''
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (code >= 0x20 && code !== 0x7f) clean += char
  }
  return clean
}

function isIosLike(): boolean {
  return isIos() || isIpadDesktopMode() || isIosClient()
}

function canShareFile(file: File): boolean {
  try {
    const nav = navigator as unknown as ShareNavigator
    return (
      typeof nav.share === 'function' &&
      typeof nav.canShare === 'function' &&
      nav.canShare({ files: [file] }) === true
    )
  } catch {
    return false
  }
}

function releaseObjectUrl(url: string): void {
  if (objectUrls.delete(url)) URL.revokeObjectURL(url)
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  objectUrls.add(url)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  const timer = setTimeout(() => {
    revokeTimers.delete(timer)
    releaseObjectUrl(url)
  }, 60_000)
  revokeTimers.add(timer)
}

async function saveBlob(blob: Blob, filename: string): Promise<'downloaded' | 'shared'> {
  let file: File | null = null
  if (isIosLike() && typeof File !== 'undefined') {
    try {
      file = new File([blob], filename, { type: 'application/octet-stream' })
    } catch {
      file = null
    }
  }
  if (file && canShareFile(file)) {
    const nav = navigator as unknown as ShareNavigator
    await nav.share!({ files: [file], title: filename })
    return 'shared'
  }
  downloadBlob(blob, filename)
  return 'downloaded'
}

async function backupResponseError(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '')
  const trimmed = raw.trimStart()
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  let payload: Record<string, unknown> = {}
  if (contentType.includes('json') || trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>
      }
    } catch {
      payload = {}
    }
  }
  const looksHtml = trimmed.startsWith('<!') || trimmed.toLowerCase().startsWith('<html')
  if (looksHtml || (res.status === 404 && !payload.error)) {
    return t('API route {path} is not available on the running server yet. Use Settings → Deploy, then restart Ciaobot.')
      .replace('{path}', BACKUP_ROUTE)
  }
  if (typeof payload.error === 'string' && payload.error) return payload.error
  return res.statusText || `HTTP ${res.status}`
}

async function downloadBackup(): Promise<void> {
  if (!canBackup.value || backupPending.value || !status.value) return
  const current = status.value
  backupPending.value = true
  backupResult.value = ''
  backupError.value = ''
  const password = backupPassword.value
  try {
    const target = new URL(BACKUP_ROUTE, window.location.origin)
    if (!/^https?:$/.test(target.protocol) || target.origin !== window.location.origin) {
      throw new Error(t('Blocked a request to another origin'))
    }
    const res = await fetch(target.pathname, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, confirm: true }),
    })
    if (res.status === 401) {
      if (window.location.pathname !== '/login' && !window.location.pathname.startsWith('/login/')) {
        window.location.assign('/login')
      }
      throw new Error(t('Your session expired. Sign in again.'))
    }
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new Error(t('The backup request was redirected. Sign in again and retry.'))
    }
    if (!res.ok) throw new Error(await backupResponseError(res))

    const blob = await res.blob()
    const filename = filenameFromDisposition(res.headers.get('content-disposition'))
      || `ciaobot-backup${current.backup_suffix}`
    const filesHeader = res.headers.get('x-ciaobot-backup-files') || ''
    const bytesHeader = res.headers.get('x-ciaobot-backup-bytes') || ''
    const files = /^\d+$/.test(filesHeader) ? filesHeader : ''
    const byteCount = bytesHeader && Number.isFinite(Number(bytesHeader)) && Number(bytesHeader) >= 0
      ? Number(bytesHeader)
      : null
    const hasSummary = !!files && byteCount !== null

    // The password has served its purpose; remove it before the file is handed off.
    backupPassword.value = ''
    backupPasswordRepeat.value = ''
    backupConfirm.value = false

    let mode: 'downloaded' | 'shared'
    try {
      mode = await saveBlob(blob, filename)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        backupResult.value = t('Backup not saved.')
        return
      }
      downloadBlob(blob, filename)
      mode = 'downloaded'
    }

    if (mode === 'shared') {
      backupResult.value = hasSummary
        ? t('Encrypted backup ready: {files} files, {size}. Choose where to save it.')
          .replace('{files}', files)
          .replace('{size}', formatBytes(byteCount!))
        : t('Encrypted backup ready. Choose where to save it.')
    } else {
      backupResult.value = hasSummary
        ? t('Encrypted backup ready: {files} files, {size}. Download started.')
          .replace('{files}', files)
          .replace('{size}', formatBytes(byteCount!))
        : t('Encrypted backup ready. Download started.')
    }
  } catch (err) {
    backupError.value = apiErrorMessage(err, t('Could not create the backup. Nothing on this server was changed.'))
  } finally {
    backupPending.value = false
  }
}

function readRestoreResult(value: unknown): RestoreResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.restored_to !== 'string' || !raw.restored_to) return null
  return {
    restore_id: typeof raw.restore_id === 'string' ? raw.restore_id : '',
    restored_to: raw.restored_to,
    file_count: typeof raw.file_count === 'number' && Number.isFinite(raw.file_count) ? raw.file_count : 0,
    total_bytes: typeof raw.total_bytes === 'number' && Number.isFinite(raw.total_bytes) ? raw.total_bytes : 0,
    steps: Array.isArray(raw.steps)
      ? raw.steps.filter((step): step is string => typeof step === 'string')
      : [],
    guide: typeof raw.guide === 'string' ? raw.guide : '',
  }
}

async function restore(): Promise<void> {
  if (!canRestore.value || restorePending.value || !restoreFile.value) return
  restorePending.value = true
  restoreError.value = ''
  restoreResult.value = null
  guideCopied.value = false
  try {
    const form = new FormData()
    form.append('file', restoreFile.value)
    form.append('password', restorePassword.value)
    form.append('confirm', 'true')
    const result = readRestoreResult(await api.postForm<unknown>(RESTORE_ROUTE, form))
    if (!result) throw new Error(t('the route answered without a restored folder'))
    restoreResult.value = result
    restorePassword.value = ''
    restoreConfirm.value = false
    restoreFile.value = null
    if (fileInput.value) fileInput.value.value = ''
  } catch (err) {
    restoreError.value = apiErrorMessage(err, t('Could not restore the backup. The running workspace was not changed.'))
  } finally {
    restorePending.value = false
  }
}

async function copyGuide(): Promise<void> {
  const guide = restoreResult.value?.guide || ''
  if (!guide) return
  if (!(await writeClipboard(guide))) {
    restoreError.value = t('The browser blocked the copy. Select the guide text and copy it by hand.')
    return
  }
  restoreError.value = ''
  guideCopied.value = true
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    copyTimer = null
    guideCopied.value = false
  }, 2000)
}

onMounted(() => { void load() })
onUnmounted(() => {
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = null
  for (const timer of revokeTimers) clearTimeout(timer)
  revokeTimers.clear()
  for (const url of [...objectUrls]) releaseObjectUrl(url)
})
</script>

<style scoped>
.server-recovery {
  container-type: inline-size;
  overflow-wrap: anywhere;
}
.recovery-skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.recovery-skeleton .recovery-section { gap: var(--space-3); }
.recovery-skeleton .settings-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1 1 220px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
}
.recovery-skeleton .sk-input {
  display: block;
  height: 38px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm, 4px);
  background: var(--bg2);
}
.recovery-skeleton .sk-btn {
  display: block;
  width: 168px;
  height: 34px;
  border-radius: var(--radius);
  background: var(--bg3);
}
.recovery-skeleton .settings-actions { margin-top: 0; }
.recovery-scope {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
  border-top: 1px solid var(--border);
  padding-top: var(--space-3);
  margin-bottom: var(--space-4);
  font-size: var(--text-sm);
}
.recovery-scope > p { margin: 0; }
.recovery-details-toggle {
  min-height: 32px;
  display: inline-flex;
  align-items: center;
}
.recovery-advanced {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: 100%;
  margin-top: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2, var(--bg));
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.5;
}
.recovery-advanced p { margin: 0; }
.recovery-warning {
  margin: 0 0 var(--space-3);
  color: var(--warning-text, var(--fg));
  font-size: var(--text-sm);
}
.recovery-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  border-top: 1px solid var(--border);
  padding-top: var(--space-4);
}
.recovery-section + .recovery-section { margin-top: var(--space-4); }
.recovery-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.recovery-fields {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}
.recovery-fields .settings-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1 1 220px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
}
.recovery-form .routine-input { width: 100%; }
.recovery-field-note {
  margin: 0;
  color: var(--warning-text, var(--fg2));
  font-size: var(--text-xs);
}
.recovery-confirm {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  min-height: var(--touch);
  padding: var(--space-1) 0;
  font-size: var(--text-sm);
  color: var(--fg2);
  line-height: 1.5;
  cursor: pointer;
}
.recovery-confirm input {
  margin-top: 2px;
  flex: 0 0 auto;
}
.recovery-file {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: var(--touch);
  color: var(--fg2);
  font-size: var(--text-sm);
  box-sizing: border-box;
}
.recovery-path {
  word-break: break-all;
  font-family: var(--font-mono, var(--font));
  font-size: var(--text-xs);
}
.recovery-result {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-3);
  background: var(--bg);
}
.recovery-result p { margin: 0; }
.recovery-result-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--fg);
}
.recovery-steps {
  margin: 0;
  padding-left: 1.25rem;
  font-size: var(--text-sm);
  line-height: 1.55;
}
.recovery-guide summary {
  cursor: pointer;
  color: var(--fg2);
  font-size: var(--text-sm);
  min-height: var(--touch);
  display: inline-flex;
  align-items: center;
}
.recovery-guide pre {
  margin: var(--space-2) 0;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2, var(--bg));
  color: var(--fg);
  font-family: var(--font-mono, var(--font));
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 320px;
  overflow: auto;
}
.recovery-guide pre:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.recovery-actions { margin-top: 0; }
.recovery-actions > button {
  flex: 0 0 auto;
  min-width: 150px;
}
@container (max-width: 720px) {
  .recovery-fields,
  .recovery-skeleton .recovery-fields {
    flex-direction: column;
  }
  .recovery-fields .settings-field,
  .recovery-skeleton .settings-field {
    flex-basis: auto;
  }
  .recovery-skeleton .sk-btn {
    width: 100%;
    max-width: 220px;
  }
  .recovery-guide pre { max-height: 220px; }
}
@media (pointer: coarse) {
  .recovery-details-toggle,
  .recovery-guide summary,
  .recovery-file,
  .recovery-confirm {
    min-height: var(--touch);
  }
  .recovery-details-toggle { min-width: var(--touch); }
  .recovery-form .routine-input { min-height: var(--touch); }
}
</style>
