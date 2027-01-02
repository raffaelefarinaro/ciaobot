<template>
  <section class="card server-health" aria-labelledby="server-health-title">
    <div class="settings-card-header settings-card-header--split">
      <div>
        <h2 id="server-health-title" class="section-title">{{ t('Server health') }}</h2>
        <p class="hint">{{ t('Live resource use, health checks and recent server events.') }}</p>
      </div>
      <div class="settings-card-header-actions server-health-actions">
        <button
          type="button"
          class="btn-secondary btn-small"
          :disabled="loading"
          :aria-busy="loading ? 'true' : undefined"
          @click="refresh()"
        >{{ loading && health ? t('Refreshing…') : t('Refresh') }}</button>
        <button
          type="button"
          class="btn-secondary btn-small"
          :disabled="!health"
          @click="downloadReport"
        >{{ t('Download report') }}</button>
      </div>
    </div>

    <p v-if="health && lastCheckedText" class="server-health-meta">
      <span class="server-health-platform">{{ platformLabel(health.platform) }}</span>
      <span>{{ t('Version') }} {{ health.version || t('Unknown') }}</span>
      <span>{{ t('Last checked') }} <time :datetime="lastCheckedIso">{{ lastCheckedText }}</time></span>
    </p>

    <p v-if="reportError" class="action-result action-result--error" role="alert">{{ reportError }}</p>
    <p v-else-if="reportStatus" class="action-result setting-feedback" role="status">{{ reportStatus }}</p>

    <!-- First load. The placeholder has the same metrics, checks and event rows
         the loaded card draws, so the layout does not jump when data lands. -->
    <SkeletonLoader v-if="!health && loading" :label="t('Checking server health')" variant="custom">
      <div class="server-health-sk" data-sk-server-health>
        <div class="server-metrics">
          <div v-for="n in 4" :key="n" class="server-metric server-metric--sk">
            <span class="sk-line sk-line--label"></span>
            <span class="sk-line sk-line--title" style="width: 58%"></span>
            <span class="sk-line sk-line--sub" style="width: 76%"></span>
          </div>
        </div>
        <div class="server-health-block">
          <span class="sk-line sk-line--label" style="width: 112px"></span>
          <div v-for="n in 3" :key="n" class="server-check server-check--sk">
            <span class="sk-check-dot"></span>
            <div class="server-check-main">
              <span class="sk-line" style="width: 34%"></span>
              <span class="sk-line sk-line--sub" style="width: 68%"></span>
            </div>
          </div>
        </div>
      </div>
    </SkeletonLoader>

    <!-- First-load failure: an error and a retry, never an empty reading. -->
    <template v-else-if="!health && loadError">
      <p class="action-result action-result--error" role="alert">
        {{ t('Could not read server health:') }} {{ loadError }}
      </p>
      <div class="action-row settings-actions">
        <button type="button" class="btn-secondary btn-small" :disabled="loading" @click="refresh()">
          {{ loading ? t('Checking…') : t('Retry') }}
        </button>
      </div>
    </template>

    <template v-else-if="health">
      <!-- A failed poll keeps the last good reading on screen and says it is stale. -->
      <p v-if="loadError" class="hint hint--warn server-health-stale" role="alert">
        {{ t('Could not refresh server health: {error}. Showing the last known health.').replace('{error}', () => loadError) }}
        <button type="button" class="set-link" :disabled="loading" @click="refresh()">
          {{ loading ? t('Checking…') : t('Retry') }}
        </button>
      </p>

      <section v-if="health.alerts.length" class="server-health-block" aria-labelledby="server-health-alerts-title">
        <h3 id="server-health-alerts-title" class="server-health-heading">{{ t('Active alerts') }}</h3>
        <ul class="server-alerts">
          <li v-for="(alert, index) in health.alerts" :key="`${index}-${alert}`" class="server-alert">
            <span class="server-alert-dot" aria-hidden="true" />
            <span>{{ alertLabel(alert) }}</span>
          </li>
        </ul>
      </section>

      <div class="server-metrics" role="list" :aria-label="t('Server metrics')">
        <div class="server-metric" role="listitem">
          <p class="server-metric-label">{{ t('CPU') }}</p>
          <p class="server-metric-value">{{ formatPercent(health.cpu_percent) }}</p>
          <p class="server-metric-sub">{{ health.cpu_percent === null ? t('Not reported') : t('Current usage') }}</p>
          <div v-if="health.cpu_percent !== null" class="server-meter" aria-hidden="true">
            <span class="server-meter-fill" :style="{ width: meterWidth(health.cpu_percent) }" />
          </div>
        </div>
        <div class="server-metric" role="listitem">
          <p class="server-metric-label">{{ t('Memory') }}</p>
          <p class="server-metric-value">{{ formatPercent(usagePercent(health.memory)) }}</p>
          <p class="server-metric-sub">{{ formatUsage(health.memory) }}</p>
          <div v-if="usagePercent(health.memory) !== null" class="server-meter" aria-hidden="true">
            <span class="server-meter-fill" :style="{ width: meterWidth(usagePercent(health.memory)) }" />
          </div>
        </div>
        <div class="server-metric" role="listitem">
          <p class="server-metric-label">{{ t('Disk') }}</p>
          <p class="server-metric-value">{{ formatPercent(usagePercent(health.disk)) }}</p>
          <p class="server-metric-sub">{{ formatUsage(health.disk) }}</p>
          <div v-if="usagePercent(health.disk) !== null" class="server-meter" aria-hidden="true">
            <span class="server-meter-fill" :style="{ width: meterWidth(usagePercent(health.disk)) }" />
          </div>
        </div>
        <div class="server-metric" role="listitem">
          <p class="server-metric-label">{{ t('Uptime') }}</p>
          <p class="server-metric-value">{{ formatUptime(health.uptime_seconds) }}</p>
          <p class="server-metric-sub">{{ t('Since server started') }}</p>
        </div>
      </div>

      <section class="server-health-block" aria-labelledby="server-health-checks-title">
        <h3 id="server-health-checks-title" class="server-health-heading">{{ t('Health checks') }}</h3>
        <p v-if="!health.checks.length" class="hint hint--compact">{{ t('No health checks reported.') }}</p>
        <ul v-else class="server-checks">
          <li
            v-for="check in health.checks"
            :key="check.id"
            class="server-check"
            :class="`server-check--${check.status}`"
          >
            <span class="sk-check-dot" aria-hidden="true" />
            <div class="server-check-main">
              <div class="server-check-head">
                <span class="server-check-label">{{ t(check.label) }}</span>
                <span class="server-check-status">{{ checkStatusLabel(check.status) }}</span>
              </div>
              <p class="hint hint--compact server-check-detail">{{ checkDetail(check.detail) }}</p>
            </div>
          </li>
        </ul>
      </section>

      <section class="server-health-block" aria-labelledby="server-health-events-title">
        <details class="server-health-events">
          <summary class="server-health-summary">
            <span id="server-health-events-title" class="server-health-heading">{{ t('Recent events') }}</span>
            <span class="server-health-count">{{ health.events.length }}</span>
          </summary>
          <div class="server-health-events-body">
            <p v-if="!health.events.length" class="hint hint--compact">{{ t('No recent events.') }}</p>
            <ol v-else class="server-events">
              <li v-for="(event, index) in health.events" :key="`${event.time}-${index}`" class="server-event">
                <time class="server-event-time" :datetime="event.time">{{ eventTime(event.time) }}</time>
                <span class="server-event-level" :class="`server-event-level--${eventLevel(event.level)}`">{{ eventLevelLabel(event.level) }}</span>
                <span class="server-event-message">{{ t(event.message) }}</span>
              </li>
            </ol>
          </div>
        </details>
      </section>
    </template>

    <!-- Opt-in health alerts. Independent of the health read so a health failure
         never hides or disables a working notification preference. -->
    <div class="server-alerts-setting" role="group" aria-labelledby="server-alerts-setting-title">
      <div class="server-alerts-setting-main">
        <p id="server-alerts-setting-title" class="routine-name">{{ t('Health alerts') }}</p>
        <p id="server-alerts-detail" class="hint hint--compact">{{ alertsDetail }}</p>
        <p v-if="alerts && alerts.available && !androidApp" class="server-alerts-push">
          <template v-if="showBrowserPush">
            <span class="server-health-dot" :class="alerts.web_push ? 'server-health-dot--ok' : 'server-health-dot--off'" aria-hidden="true" />
            <span>{{ alerts.web_push ? t('Active browser push subscriptions.') : t('No active browser push subscriptions.') }}</span>
          </template>
          <span v-if="iosApp">{{ t('The Ciaobot app delivers health alerts when notifications are on in') }}
            <a class="server-inline-link" href="/settings#settings-notifications" @click="emit('notifications', $event)">{{ t('Settings → Notifications') }}</a>.</span>
          <span v-else-if="desktop">{{ t('Ciaobot for Mac delivers health alerts when notifications are on in') }}
            <a class="server-inline-link" href="/settings#settings-notifications" @click="emit('notifications', $event)">{{ t('Settings → Notifications') }}</a>.</span>
          <span v-else>{{ t('Device notifications are opt-in in') }}
            <a class="server-inline-link" href="/settings#settings-notifications" @click="emit('notifications', $event)">{{ t('Settings → Notifications') }}</a>.</span>
        </p>
        <p v-if="alertsError" class="action-result action-result--error" role="alert">
          {{ alertsError }}
          <button type="button" class="set-link set-link--quiet" :disabled="alertsLoading" @click="loadAlerts">
            {{ alertsLoading ? t('Checking…') : t('Retry') }}
          </button>
        </p>
      </div>
      <SettingsSwitch
        :checked="alerts?.enabled ?? false"
        :disabled="!canToggleAlerts"
        :busy="alertsLoading || alertsSaving"
        :aria-label="t('Health alerts')"
        aria-describedby="server-alerts-detail"
        @toggle="toggleAlerts"
      />
    </div>

    <nav class="server-health-links" :aria-label="t('Related settings')">
      <span class="server-health-links-label">{{ t('Related settings') }}</span>
      <a class="server-inline-link" href="/settings/providers">{{ t('Providers') }}</a>
      <a class="server-inline-link" href="/settings#updates">{{ t('Updates') }}</a>
      <a class="server-inline-link" href="/settings/workspace#settings-memory-backup">{{ t('Backup') }}</a>
    </nav>
  </section>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../../lib/api'
import { apiErrorMessage } from '../../lib/errorMessage'
import { formatLocale } from '../../i18n'
import { formatTime } from '../../lib/time'
import SkeletonLoader from '../SkeletonLoader.vue'
import SettingsSwitch from './SettingsSwitch.vue'
import { isDesktopClient, isIosClient, isNativeMobileClient } from '../../lib/pwaPlatform'

interface UsagePair {
  used: number
  total: number
}

interface HealthCheck {
  id: string
  status: 'ok' | 'warning' | 'unknown'
  label: string
  detail: string
}

interface ServerEvent {
  time: string
  level: string
  message: string
}

interface ServerHealth {
  platform: 'macos' | 'linux' | 'other'
  cpu_percent: number | null
  memory: UsagePair | null
  disk: UsagePair | null
  uptime_seconds: number
  version: string
  checks: HealthCheck[]
  events: ServerEvent[]
  alerts: string[]
}

interface ServerAlerts {
  enabled: boolean
  available: boolean
  web_push?: boolean
}

function parseUsage(value: unknown): UsagePair | null | undefined {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const pair = value as Record<string, unknown>
  if (typeof pair.used !== 'number' || !Number.isFinite(pair.used)
    || typeof pair.total !== 'number' || !Number.isFinite(pair.total)) return undefined
  return { used: pair.used, total: pair.total }
}

function parseHealthResponse(value: unknown): ServerHealth {
  const invalid = () => new Error(t('The server returned an invalid health response.'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const raw = value as Record<string, unknown>
  if (raw.platform !== 'macos' && raw.platform !== 'linux' && raw.platform !== 'other') throw invalid()
  if (raw.cpu_percent !== null
    && (typeof raw.cpu_percent !== 'number' || !Number.isFinite(raw.cpu_percent))) throw invalid()
  const memory = parseUsage(raw.memory)
  const disk = parseUsage(raw.disk)
  if (memory === undefined || disk === undefined) throw invalid()
  if (typeof raw.uptime_seconds !== 'number' || !Number.isFinite(raw.uptime_seconds)) throw invalid()
  if (typeof raw.version !== 'string') throw invalid()
  if (!Array.isArray(raw.checks) || !Array.isArray(raw.events) || !Array.isArray(raw.alerts)) throw invalid()
  const checks: HealthCheck[] = []
  for (const item of raw.checks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid()
    const check = item as Record<string, unknown>
    if (typeof check.id !== 'string' || typeof check.label !== 'string' || typeof check.detail !== 'string'
      || typeof check.status !== 'string') throw invalid()
    const status: HealthCheck['status'] = check.status === 'ok' || check.status === 'warning' ? check.status : 'unknown'
    checks.push({ id: check.id, status, label: check.label, detail: check.detail })
  }
  const events: ServerEvent[] = []
  for (const item of raw.events) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid()
    const event = item as Record<string, unknown>
    if (typeof event.time !== 'string' || typeof event.level !== 'string' || typeof event.message !== 'string') {
      throw invalid()
    }
    events.push({ time: event.time, level: event.level, message: event.message })
  }
  if (!raw.alerts.every((alert): alert is string => typeof alert === 'string')) throw invalid()
  return {
    platform: raw.platform,
    cpu_percent: raw.cpu_percent as number | null,
    memory,
    disk,
    uptime_seconds: raw.uptime_seconds,
    version: raw.version,
    checks,
    events,
    alerts: [...raw.alerts],
  }
}

function parseAlertsResponse(value: unknown): ServerAlerts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(t('The server returned invalid alert settings.'))
  }
  const raw = value as Record<string, unknown>
  if (typeof raw.enabled !== 'boolean' || typeof raw.available !== 'boolean') {
    throw new Error(t('The server returned invalid alert settings.'))
  }
  if (raw.web_push !== undefined && typeof raw.web_push !== 'boolean') {
    throw new Error(t('The server returned invalid alert settings.'))
  }
  return {
    enabled: raw.enabled,
    available: raw.available,
    ...(typeof raw.web_push === 'boolean' ? { web_push: raw.web_push } : {}),
  }
}

const emit = defineEmits<{ notifications: [event: MouseEvent] }>()
const props = withDefaults(defineProps<{
  /** False pauses polling while the parent hides the card. */
  active?: boolean
}>(), { active: true })

const POLL_MS = 30_000

const health = ref<ServerHealth | null>(null)
const loading = ref(false)
const loadError = ref('')
const lastCheckedAt = ref<Date | null>(null)
const reportStatus = ref('')
const reportError = ref('')

const alerts = ref<ServerAlerts | null>(null)
const alertsLoading = ref(false)
const alertsSaving = ref(false)
const alertsError = ref('')
let alertsSeq = 0

let healthSeq = 0
let pollTimer: ReturnType<typeof setTimeout> | undefined
let disposed = false

const lastCheckedIso = computed(() => lastCheckedAt.value?.toISOString() ?? '')
const lastCheckedText = computed(() => (lastCheckedAt.value ? formatTime(lastCheckedAt.value.toISOString()) : ''))

/** Native clients deliver health alerts themselves over the event stream (iOS
 *  and Mac) or not at all (Android), so the server's browser Web Push count is
 *  only meaningful in a browser. */
const desktop = isDesktopClient()
const iosApp = isIosClient()
const androidApp = isNativeMobileClient() && !iosApp
const showBrowserPush = !desktop && !iosApp && !androidApp

const canToggleAlerts = computed(() =>
  !!alerts.value && alerts.value.available && !alertsLoading.value && !alertsSaving.value)

const alertsDetail = computed(() => {
  if (!alerts.value) {
    return alertsLoading.value ? t('Checking alert settings…') : t('Alerts are unavailable right now.')
  }
  if (!alerts.value.available) return t('Health alerts are not available on this server.')
  if (androidApp) {
    return alerts.value.enabled
      ? t('Alerts are on. This Android app does not receive health alerts; use a browser or the Ciaobot iPhone or Mac app to receive them.')
      : t('Alerts are off. This Android app does not receive health alerts; turn them on and use a browser or the Ciaobot iPhone or Mac app.')
  }
  return alerts.value.enabled
    ? t('Alerts are on. The server notifies your devices when a health check needs attention.')
    : t('Alerts are off. Turn them on to be notified when a server health check needs attention.')
})

const numberFormat = computed(() => new Intl.NumberFormat(formatLocale.value, { maximumFractionDigits: 1 }))

function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return t('Unavailable')
  return `${numberFormat.value.format(Math.max(0, value))}%`
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return t('Unavailable')
  if (bytes < 1024) return `${numberFormat.value.format(Math.round(bytes))} B`
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${numberFormat.value.format(value)} ${units[unit]}`
}

function usagePercent(pair: UsagePair | null): number | null {
  if (!pair || !Number.isFinite(pair.used) || !Number.isFinite(pair.total) || pair.total <= 0) return null
  return Math.min(100, Math.max(0, (pair.used / pair.total) * 100))
}

function formatUsage(pair: UsagePair | null): string {
  if (!pair || !Number.isFinite(pair.used) || !Number.isFinite(pair.total) || pair.total <= 0) return t('Not reported')
  return `${formatBytes(pair.used)} / ${formatBytes(pair.total)}`
}

function meterWidth(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '0%'
  return `${Math.min(100, Math.max(0, value))}%`
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return t('Unavailable')
  const total = Math.floor(seconds)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return `${total}s`
}

function platformLabel(platform: string): string {
  if (platform === 'macos') return 'macOS'
  if (platform === 'linux') return 'Linux'
  if (platform === 'other') return t('Other')
  return platform || t('Unknown')
}

const ALERT_LABELS: Record<string, string> = {
  cpu_high: 'High CPU usage',
  memory_high: 'High memory usage',
  disk_low: 'Low disk space',
  service_unhealthy: 'Ciaobot service is unhealthy',
  reverse_proxy_unhealthy: 'Reverse proxy is unhealthy',
  update_failed: 'Ciaobot update failed',
  update_rolled_back: 'Update was rolled back to the previous version',
  backup_offline: 'Memory backup is offline',
  backup_needs_attention: 'Memory backup needs attention',
  provider_signed_out: 'A provider is signed out',
}

function alertLabel(code: string): string {
  const key = ALERT_LABELS[String(code)]
  return key ? t(key) : t('Unrecognized server alert')
}

function checkStatusLabel(status: string): string {
  if (status === 'ok') return t('OK')
  if (status === 'warning') return t('Warning')
  return t('Unknown')
}

// server_health.py emits fixed summaries except for these lists of product names.
function checkDetail(detail: string): string {
  const inactive = /^Installed reverse proxy is not active: (Caddy|nginx|Caddy, nginx)\.$/.exec(detail)
  if (inactive) return t('Installed reverse proxy is not active: {names}.').replace('{names}', () => inactive[1])
  const active = /^(Caddy|nginx|Caddy, nginx) is active; routing to Ciaobot is not verified\.$/.exec(detail)
  if (active) return t('{names} is active; routing to Ciaobot is not verified.').replace('{names}', () => active[1])
  const signedOut = /^Signed out after being connected: ([\w -]+(?:, [\w -]+)*)\.$/.exec(detail)
  if (signedOut) return t('Signed out after being connected: {names}.').replace('{names}', () => signedOut[1])
  return t(detail)
}

function eventLevelLabel(level: string): string {
  if (level === 'error') return t('Error')
  if (level === 'warning') return t('Warning')
  return level
}

function eventTime(time: string): string {
  return formatTime(time) || time
}

function eventLevel(level: string): string {
  const lower = level.toLowerCase()
  if (lower.includes('error') || lower.includes('crit') || lower.includes('fail')) return 'error'
  if (lower.includes('warn')) return 'warning'
  if (lower.includes('debug') || lower.includes('trace')) return 'debug'
  return 'info'
}

function stopPolling() {
  if (pollTimer !== undefined) {
    clearTimeout(pollTimer)
    pollTimer = undefined
  }
}

function schedulePoll() {
  stopPolling()
  if (disposed || !props.active || document.visibilityState === 'hidden') return
  pollTimer = setTimeout(() => {
    pollTimer = undefined
    if (loading.value) {
      schedulePoll()
      return
    }
    void refresh()
  }, POLL_MS)
}

async function refresh() {
  if (loading.value) return
  const ticket = ++healthSeq
  loading.value = true
  reportStatus.value = ''
  reportError.value = ''
  try {
    const next = parseHealthResponse(await api.get<unknown>('/api/server/health'))
    if (ticket !== healthSeq) return
    health.value = next
    lastCheckedAt.value = new Date()
    loadError.value = ''
  } catch (error) {
    if (ticket !== healthSeq) return
    loadError.value = apiErrorMessage(error, t('unknown error'))
  } finally {
    if (ticket === healthSeq) {
      loading.value = false
      schedulePoll()
    }
  }
}

async function loadAlerts() {
  if (alertsLoading.value || alertsSaving.value) return
  const ticket = ++alertsSeq
  alertsLoading.value = true
  alertsError.value = ''
  try {
    const next = parseAlertsResponse(await api.get<unknown>('/api/server/alerts'))
    if (ticket !== alertsSeq) return
    alerts.value = next
  } catch (error) {
    if (ticket !== alertsSeq) return
    alertsError.value = `${t('Could not read alert settings:')} ${apiErrorMessage(error, t('unknown error'))}`
  } finally {
    if (ticket === alertsSeq) alertsLoading.value = false
  }
}

async function toggleAlerts() {
  if (!canToggleAlerts.value || !alerts.value) return
  const previous = alerts.value
  alertsSaving.value = true
  alertsError.value = ''
  const ticket = ++alertsSeq
  try {
    const next = parseAlertsResponse(await api.post<unknown>('/api/server/alerts', { enabled: !previous.enabled }))
    if (ticket !== alertsSeq) return
    alerts.value = {
      enabled: next.enabled,
      available: next.available,
      web_push: next.web_push ?? previous.web_push,
    }
  } catch (error) {
    if (ticket !== alertsSeq) return
    alerts.value = previous
    alertsError.value = `${t('Could not save alert settings:')} ${apiErrorMessage(error, t('unknown error'))}`
  } finally {
    if (ticket === alertsSeq) alertsSaving.value = false
  }
}

function sanitizeText(value: unknown, max = 2000): string {
  let clean = ''
  for (const char of String(value ?? '')) {
    const code = char.charCodeAt(0)
    const allowed = code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)
    if (!allowed) continue
    clean += char
    if (clean.length >= max) break
  }
  return clean
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function sanitizedUsage(value: unknown): { used: number | null, total: number | null } | null {
  if (!value || typeof value !== 'object') return null
  const pair = value as Record<string, unknown>
  return { used: finiteNumber(pair.used), total: finiteNumber(pair.total) }
}

function buildReport() {
  const data = health.value
  if (!data) return null
  return {
    generated_at: new Date().toISOString(),
    platform: sanitizeText(data.platform, 32),
    version: sanitizeText(data.version, 64),
    cpu_percent: finiteNumber(data.cpu_percent),
    memory: sanitizedUsage(data.memory),
    disk: sanitizedUsage(data.disk),
    uptime_seconds: finiteNumber(data.uptime_seconds),
    checks: Array.isArray(data.checks)
      ? data.checks.map((check) => ({
          id: sanitizeText(check.id, 128),
          status: sanitizeText(check.status, 32),
          label: sanitizeText(check.label, 200),
          detail: sanitizeText(check.detail),
        }))
      : [],
    events: Array.isArray(data.events)
      ? data.events.map((event) => ({
          time: sanitizeText(event.time, 64),
          level: sanitizeText(event.level, 32),
          message: sanitizeText(event.message),
        }))
      : [],
    alerts: Array.isArray(data.alerts)
      ? data.alerts.map((alert) => sanitizeText(alertLabel(sanitizeText(alert, 128))))
      : [],
  }
}

function downloadReport() {
  reportStatus.value = ''
  reportError.value = ''
  const report = buildReport()
  if (!report) return
  try {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    const stamp = (lastCheckedAt.value ?? new Date()).toISOString().replace(/[:.]/g, '-')
    link.href = url
    link.download = `ciaobot-server-health-${stamp}.json`
    link.rel = 'noopener'
    document.body.appendChild(link)
    link.click()
    link.remove()
    // The iOS save picker verifies the session before starting its download.
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
    reportStatus.value = t('Report downloaded.')
  } catch (error) {
    reportError.value = `${t('Could not download the report:')} ${apiErrorMessage(error, t('unknown error'))}`
  }
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    stopPolling()
    return
  }
  if (!disposed && props.active) {
    void refresh()
    schedulePoll()
  }
}

watch(() => props.active, (active) => {
  if (!active) {
    stopPolling()
    return
  }
  void refresh()
  schedulePoll()
})

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
  void refresh()
  void loadAlerts()
})

onBeforeUnmount(() => {
  disposed = true
  healthSeq += 1
  alertsSeq += 1
  stopPolling()
  document.removeEventListener('visibilitychange', onVisibilityChange)
})
</script>

<style scoped>
.server-health {
  overflow-wrap: anywhere;
  container-type: inline-size;
}

.server-health-actions {
  flex-wrap: wrap;
}
.server-health .btn-small,
.server-health .server-health-actions button.btn-small {
  min-height: var(--touch);
  white-space: normal;
}
.server-health .set-link {
  display: inline-flex;
  align-items: center;
  min-height: var(--touch);
}

.server-health-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-4);
  margin: 0;
  color: var(--fg3);
  font-size: var(--text-xs);
  line-height: 1.5;
}
.server-health-platform {
  color: var(--fg2);
  font-weight: 600;
}

/* Loading shape */
.server-health-sk {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}
.server-metric--sk,
.server-check--sk {
  pointer-events: none;
}
.server-metric--sk {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.server-check--sk .server-check-main {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

/* Metrics */
.server-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-3);
}
.server-metric {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--bg2) 62%, transparent);
}
.server-metric p {
  margin: 0;
}
.server-metric-label {
  overflow-wrap: anywhere;
  color: var(--fg3);
  font-size: var(--text-xs);
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}
.server-metric-value {
  overflow-wrap: anywhere;
  color: var(--fg);
  font-size: var(--text-lg);
  font-weight: 650;
  letter-spacing: -0.01em;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
}
.server-metric-sub {
  color: var(--fg3);
  font-size: var(--text-xs);
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.server-meter {
  height: 5px;
  margin-top: var(--space-1);
  overflow: hidden;
  border-radius: var(--radius-pill, 9999px);
  background: var(--bg3);
}
.server-meter-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--accent);
  transition: width 200ms var(--ease);
}
@media (prefers-reduced-motion: reduce) {
  .server-meter-fill { transition: none; }
}

/* Sections */
.server-health-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}
.server-health-heading {
  margin: 0;
  color: var(--fg2);
  font-size: var(--text-xs);
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

/* Active alerts */
.server-alerts {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}
.server-alert {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: 1px solid color-mix(in srgb, var(--warning) 42%, var(--border));
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--warning) 12%, var(--bg2));
  color: var(--fg);
  font-size: var(--text-sm);
  line-height: 1.5;
}
.server-alert-dot {
  width: 7px;
  height: 7px;
  margin-top: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--warning);
}

/* Health checks */
.server-checks {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.server-check {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  min-width: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.server-check--warning {
  border-color: color-mix(in srgb, var(--warning) 42%, var(--border));
}
.server-check--unknown {
  border-style: dashed;
}
.sk-check-dot {
  width: 8px;
  height: 8px;
  margin-top: 5px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--fg3);
}
.server-check--ok .sk-check-dot { background: var(--success); }
.server-check--warning .sk-check-dot { background: var(--warning); }
.server-check--unknown .sk-check-dot { background: var(--fg3); }
.server-check-main {
  flex: 1 1 auto;
  min-width: 0;
}
.server-check-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
}
.server-check-label {
  color: var(--fg);
  font-size: var(--text-sm);
  font-weight: 650;
}
.server-check-status {
  color: var(--fg3);
  font-size: var(--text-xs);
  font-weight: 600;
}
.server-check--ok .server-check-status { color: var(--success); }
.server-check--warning .server-check-status { color: var(--warning); }
.server-check-detail {
  margin-top: var(--space-1);
  color: var(--fg2);
}

/* Recent events: collapsed by default so long logs do not stretch the card. */
.server-health-events {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.server-health-summary {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  padding: 0 var(--space-3);
  cursor: pointer;
  list-style: none;
}
.server-health-summary::-webkit-details-marker { display: none; }
.server-health-summary::after {
  content: '';
  width: 6px;
  height: 6px;
  margin-left: auto;
  flex: 0 0 auto;
  border-right: 1.5px solid var(--fg3);
  border-bottom: 1.5px solid var(--fg3);
  transform: rotate(45deg);
  transition: transform 120ms var(--ease);
}
.server-health-events[open] .server-health-summary::after {
  transform: rotate(-135deg);
}
.server-health-summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
@media (prefers-reduced-motion: reduce) {
  .server-health-summary::after { transition: none; }
}
.server-health-count {
  color: var(--fg3);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}
.server-health-events-body {
  border-top: 1px solid var(--border);
}
.server-health-events-body > .hint {
  padding: var(--space-3);
}
.server-events {
  display: flex;
  flex-direction: column;
  max-height: 280px;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  background: transparent;
  list-style: none;
}
.server-event {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr);
  align-items: baseline;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border);
  font-size: var(--text-xs);
  line-height: 1.5;
}
.server-event:last-child { border-bottom: 0; }
.server-event-time {
  color: var(--fg3);
  font-family: var(--font-mono, var(--font));
  white-space: nowrap;
}
.server-event-level {
  padding: 1px 6px;
  border: 1px solid var(--border-strong, var(--border));
  border-radius: var(--radius-xs, 4px);
  color: var(--fg2);
  font-family: var(--font-mono, var(--font));
  font-size: 11px;
  font-weight: 600;
  text-transform: lowercase;
}
.server-event-level--warning {
  border-color: color-mix(in srgb, var(--warning) 48%, var(--border));
  color: var(--warning);
}
.server-event-level--error {
  border-color: color-mix(in srgb, var(--error) 48%, var(--border));
  color: var(--error-text);
}
.server-event-message {
  min-width: 0;
  color: var(--fg2);
  overflow-wrap: anywhere;
}

/* Alert opt-in row */
.server-alerts-setting {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-3) 0;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
}
.server-alerts-setting-main {
  min-width: 0;
  max-width: 76ch;
}
.server-alerts-setting-main p {
  margin: 0;
}
.server-alerts-push {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-2);
  margin-top: var(--space-2) !important;
  color: var(--fg3);
  font-size: var(--text-xs);
  line-height: 1.5;
}
.server-health-dot {
  width: 7px;
  height: 7px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--fg3);
}
.server-health-dot--ok { background: var(--success); }
.server-health-dot--off { background: var(--fg3); }
.server-alerts-setting .action-result {
  margin-top: var(--space-2);
}

/* Related links */
.server-health-links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-4);
  font-size: var(--text-sm);
}
.server-health-links-label {
  color: var(--fg3);
  font-size: var(--text-xs);
}
.server-inline-link {
  display: inline-flex;
  align-items: center;
  min-height: var(--touch);
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.server-inline-link:hover {
  color: var(--accent-strong);
}

.server-health-stale .set-link { margin-left: var(--space-1); }

@container (max-width: 720px) {
  .server-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .server-alerts-setting {
    align-items: flex-start;
  }
  .server-alerts-setting :deep(.settings-switch) {
    margin-inline-start: auto;
  }
}

@container (max-width: 480px) {
  .server-health-actions {
    width: 100%;
  }
  .server-health-actions .btn-small {
    flex: 1 1 auto;
  }
  .server-event {
    grid-template-columns: auto minmax(0, 1fr);
  }
  .server-event-message {
    grid-column: 1 / -1;
  }
  .server-health-links {
    gap: var(--space-1) var(--space-3);
  }
  .server-inline-link {
    min-height: var(--touch);
  }
}

/* The full Settings shell leaves 269px inside the card on a 390px phone. */
@container (max-width: 248px) {
  .server-metrics {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
