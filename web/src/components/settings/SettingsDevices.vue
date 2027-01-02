<template>
  <!-- Loading and failure take the pairing card's place until a list exists:
       "Check again" keeps the current list on screen while it re-reads. -->
  <div v-if="!loaded" id="other-devices" class="card">
    <div class="settings-card-header">
      <h2 class="section-title">{{ t('Connect a device') }}</h2>
    </div>
    <p v-if="error" class="action-result" role="alert">{{ error }}</p>
    <p v-else class="hint">{{ t('Looking up addresses…') }}</p>
    <button v-if="error" class="btn-secondary btn-small" type="button" @click="load">{{ t('Check again') }}</button>
  </div>

  <template v-else-if="primary">
    <!-- An HTTPS address exists: one pairing card for the iPhone app. -->
    <div id="other-devices" class="card devices-pair" :class="{ 'devices-pair--no-qr': phone }">
      <!-- A phone cannot scan its own screen: it gets the address to type in. -->
      <div v-if="!phone" class="devices-qr">
        <!-- Generated locally; nothing is sent anywhere to render it. -->
        <div class="devices-qr-code" role="img" :aria-label="t('QR code for {url}').replace('{url}', () => primary!.url)" v-html="qrSvg"></div>
        <span class="devices-qr-mark" aria-hidden="true"><CiaoMark /></span>
      </div>
      <div class="devices-pair-body">
        <p class="devices-server">
          <span class="devices-server-tile" aria-hidden="true">{{ serverInitial }}</span>
          <span class="devices-server-name">{{ serverName }}</span>
        </p>
        <template v-if="phone">
          <h2 class="section-title devices-pair-title">{{ t('Add this address in the Ciaobot iPhone app') }}</h2>
          <p class="hint">{{ t('Copy the address, open the app, tap Add Server, and sign in with your Ciaobot password.') }}</p>
        </template>
        <template v-else>
          <h2 class="section-title devices-pair-title">{{ t('Scan with the Ciaobot iPhone app') }}</h2>
          <p class="hint">{{ t('Open the app, tap Scan QR Code, and sign in with your Ciaobot password. The code holds only the address.') }}</p>
        </template>
        <div class="devices-address">
          <span class="devices-live" aria-hidden="true"></span>
          <code class="devices-url">{{ primary.url }}</code>
          <button class="btn-secondary btn-small" type="button" :class="{ copied: copied === primary.url }" @click="copy(primary.url)">
            {{ copied === primary.url ? t('Copied') : t('Copy') }}
          </button>
        </div>
        <ul v-if="otherSecure.length" class="devices-list devices-list--more" :aria-label="t('Other HTTPS addresses')">
          <li v-for="entry in otherSecure" :key="entry.url" class="device-row" data-kind="trusted">
            <code class="devices-url devices-url--small">{{ entry.url }}</code>
            <button class="btn-secondary btn-small" type="button" :class="{ copied: copied === entry.url }" @click="copy(entry.url)">
              {{ copied === entry.url ? t('Copied') : t('Copy') }}
            </button>
          </li>
        </ul>
        <div class="devices-stores">
          <a class="btn-small devices-store" :href="IOS_APP_STORE_URL" target="_blank" rel="noopener noreferrer">{{ t('Download on the App Store') }}</a>
          <a class="btn-secondary btn-small devices-store-android" :href="ANDROID_APP_GROUP_URL" target="_blank" rel="noopener noreferrer">{{ t('Join testers group') }}</a>
        </div>
      </div>
    </div>

    <div id="settings-other-ways-in" class="card">
      <div class="settings-card-header">
        <h2 class="section-title">{{ t('Other ways in') }}</h2>
      </div>
      <div class="devices-way">
        <span class="devices-way-title">{{ viaTailscale ? t('Any browser on your Tailscale network') : t('Any browser that can reach this address') }}</span>
        <span class="hint">{{ t('Open the address above and sign in. Android: Install app from the browser menu.') }}</span>
      </div>
      <details v-if="localAddresses.length" class="devices-local">
        <summary class="devices-summary">{{ t('Addresses for the same Wi-Fi only (browser, no iPhone app)') }}</summary>
        <ul class="devices-list">
          <li v-for="entry in localAddresses" :key="entry.url" class="device-row" :data-kind="entry.kind">
            <code class="devices-url devices-url--small">{{ entry.url }}</code>
            <span class="set-tag">{{ entry.loopback ? t('This computer') : 'Wi-Fi' }}</span>
            <button class="btn-secondary btn-small" type="button" :class="{ copied: copied === entry.url }" @click="copy(entry.url)">
              {{ copied === entry.url ? t('Copied') : t('Copy') }}
            </button>
          </li>
        </ul>
      </details>
    </div>
  </template>

  <template v-else>
    <!-- No HTTPS address yet: the steps that make one, and the browser-only
         way in that works on this network today. -->
    <div id="other-devices" class="card devices-setup">
      <div class="devices-setup-body">
        <h2 class="section-title">{{ t('Connect your iPhone in three steps') }}</h2>
        <p class="hint">{{ t('The iPhone app needs a secure (HTTPS) address. Tailscale gives you one for free, and it works from anywhere.') }}</p>
        <ol class="devices-steps">
          <li>{{ t('Install Tailscale on this computer and on your iPhone, and sign in to both with the same account.') }}</li>
          <li>{{ t('Ciaobot sets up private HTTPS automatically. If your tailnet requires approval, follow the guide to enable HTTPS.') }}</li>
          <li v-if="phone">{{ t('Come back here for the address, then add it in the app.') }}</li>
          <li v-else>{{ t('Scan the QR code here when it appears.') }}</li>
        </ol>
        <div class="action-row devices-actions">
          <a class="btn-primary btn-small" :href="REMOTE_GUIDE_URL" target="_blank" rel="noopener noreferrer">{{ t('Open the step-by-step guide') }}</a>
          <button class="btn-secondary btn-small" type="button" :disabled="loading" @click="load">
            {{ loading ? t('Checking…') : t('Check again') }}
          </button>
        </div>
        <p v-if="error" class="action-result" role="alert">{{ error }}</p>
      </div>
      <div v-if="!phone" class="devices-qr-placeholder" aria-hidden="true">{{ t('The QR appears here once the HTTPS address is found') }}</div>
    </div>

    <div id="settings-same-wi-fi-in-a-browser" class="card">
      <div class="settings-card-header">
        <h2 class="section-title">{{ t('Same Wi-Fi, in a browser') }}</h2>
        <p class="hint">{{ t('Works now on this network only. The iPhone app can\'t use it.') }}</p>
      </div>
      <ul v-if="sameNetwork.length" class="devices-list">
        <li v-for="entry in sameNetwork" :key="entry.url" class="device-row" :data-kind="entry.kind">
          <code class="devices-url">{{ entry.url }}</code>
          <span v-if="entry.loopback" class="set-tag">{{ t('This computer') }}</span>
          <button class="btn-secondary btn-small" type="button" :class="{ copied: copied === entry.url }" @click="copy(entry.url)">
            {{ copied === entry.url ? t('Copied') : t('Copy') }}
          </button>
        </li>
      </ul>
      <p v-else class="hint">{{ t('No network address found.') }}</p>
    </div>
  </template>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import qrcode from 'qrcode-generator'
import CiaoMark from '../CiaoMark.vue'
import { api } from '../../lib/api'
import { errorMessage } from '../../lib/errorMessage'
import { writeClipboard } from '../../lib/codeCopy'
import { ANDROID_APP_GROUP_URL, IOS_APP_STORE_URL, REMOTE_GUIDE_URL } from '../../lib/nativeApps'
import { isPhone } from '../../lib/pwaPlatform'

const phone = isPhone()

interface DeviceAddress {
  url: string
  kind: 'trusted' | 'lan' | 'loopback'
  // Only on trusted entries: found via Tailscale Serve.
  source?: 'tailscale'
  secure: boolean
  loopback: boolean
}

const addresses = ref<DeviceAddress[]>([])
const loading = ref(true)
const loaded = ref(false)
const error = ref('')
const copied = ref<string | null>(null)

function hostname(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/** Only an HTTPS address that another device can reach pairs the iPhone app. */
const secure = computed(() => addresses.value.filter(entry => entry.secure && !entry.loopback))
/** A Tailscale `*.ts.net` name works from anywhere the phone is signed in, so
 *  it leads when there are several. */
const primary = computed<DeviceAddress | null>(() => (
  secure.value.find(entry => hostname(entry.url).endsWith('.ts.net')) ?? secure.value[0] ?? null
))
const otherSecure = computed(() => secure.value.filter(entry => entry !== primary.value))
const viaTailscale = computed(() => primary.value?.source === 'tailscale' || hostname(primary.value?.url ?? '').endsWith('.ts.net'))
/** Plain HTTP on the network, then this computer's own address. */
const localAddresses = computed(() => addresses.value.filter(entry => !entry.secure))
const sameNetwork = computed(() => {
  const lan = localAddresses.value.filter(entry => !entry.loopback)
  return lan.length ? lan : localAddresses.value
})

/** The machine's name as the address carries it: the first label of the host. */
const serverName = computed(() => hostname(primary.value?.url ?? '').split('.')[0] || t('This computer'))
const serverInitial = computed(() => serverName.value.charAt(0).toUpperCase())

const qrSvg = computed(() => {
  if (!primary.value) return ''
  // Type 0 lets the library pick the smallest version that fits. Error
  // correction "H" keeps the code readable with the mark over its centre.
  const qr = qrcode(0, 'H')
  qr.addData(primary.value.url)
  qr.make()
  return qr.createSvgTag({ scalable: true, margin: 0 })
})

async function load() {
  loading.value = true
  error.value = ''
  try {
    const res = await api.get<{
      port: number
      addresses: DeviceAddress[]
    }>('/api/addresses')
    addresses.value = res.addresses || []
    loaded.value = true
  } catch (e) {
    error.value = t('Could not read addresses: {error}').replace('{error}', () => errorMessage(e))
  } finally {
    loading.value = false
  }
}

async function copy(url: string) {
  const copiedOk = await writeClipboard(url)
  if (!copiedOk) return
  copied.value = url
  setTimeout(() => {
    if (copied.value === url) copied.value = null
  }, 1500)
}

// A list that changed under a "Copied" label must not keep it.
watch(addresses, () => { copied.value = null })

let refresh: ReturnType<typeof setInterval>
onMounted(() => {
  void load()
  refresh = setInterval(() => {
    if (!primary.value && !loading.value && !document.hidden) void load()
  }, 10000)
})
onBeforeUnmount(() => clearInterval(refresh))
</script>

<!-- The card scaffolding (`.card`, `.section-title`, `.settings-card-header`,
     `.hint`, `.action-result`, `.set-tag`) lives in the sheet SettingsView
     also loads. -->

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .copied { animation: copy-confirmed 240ms var(--ease); }
}
@keyframes copy-confirmed {
  from { border-color: var(--accent); color: var(--accent); }
}
/* The pairing card: the QR beside who and what it pairs. */
.devices-pair {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--space-5);
  align-items: center;
}
.devices-qr {
  position: relative;
  width: 13rem;
  padding: var(--space-3);
  border-radius: var(--radius);
  /* The quiet zone has to stay white for reliable scanning, in either theme. */
  background: #fff;
}
.devices-qr-code :deep(svg) {
  display: block;
  width: 100%;
  height: auto;
}
/* The Ciaobot mark over the centre, on a white halo so no module touches it. */
.devices-qr-mark {
  position: absolute;
  top: 50%;
  left: 50%;
  display: grid;
  place-items: center;
  width: 22%;
  aspect-ratio: 1;
  padding: 4px;
  border-radius: var(--radius-sm);
  background: #fff;
  box-shadow: 0 0 0 4px #fff;
  color: #000;
  transform: translate(-50%, -50%);
}
.devices-pair-body {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  min-width: 0;
}
.devices-server {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  color: var(--fg);
  font-weight: 600;
}
.devices-server-tile {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  background: var(--bg3);
  box-shadow: inset 0 0 0 1px var(--border-strong);
  font-size: var(--text-sm);
  font-weight: 700;
}
.devices-server-name { min-width: 0; overflow-wrap: anywhere; }
.devices-pair-title { margin: var(--space-1) 0 0; }
.devices-address {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  margin-top: var(--space-2);
  padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.devices-live {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--success);
}
.devices-url {
  flex: 1;
  min-width: 0;
  color: var(--fg);
  overflow-wrap: anywhere;
}
.devices-url--small { font-size: var(--text-xs); }
.devices-store { margin-top: var(--space-2); }
.devices-stores { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.devices-stores .devices-store, .devices-stores .devices-store-android { margin-top: var(--space-2); }
.devices-list {
  width: 100%;
  margin: var(--space-2) 0 0;
  padding: 0;
  list-style: none;
}
.device-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-top: 1px solid var(--border);
}
.devices-list--more .device-row:first-child { border-top: 0; }
.device-row button,
.devices-address button,
.devices-actions > * { min-height: var(--touch); }

.devices-way {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--space-3) 0;
  border-top: 1px solid var(--border);
}
.devices-way-title { color: var(--fg); font-size: var(--text-sm); font-weight: 600; }

/* A native disclosure, drawn like the other Settings disclosures. */
.devices-summary {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  color: var(--fg2);
  font-size: var(--text-sm);
  cursor: pointer;
  list-style: none;
}
.devices-summary::-webkit-details-marker { display: none; }
.devices-summary::before {
  content: '';
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  margin: 0 2px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 120ms var(--ease);
}
.devices-local[open] > .devices-summary::before { transform: rotate(45deg); }
@media (prefers-reduced-motion: reduce) {
  .devices-summary::before { transition: none; }
}
.devices-summary:hover { color: var(--fg); }
.devices-summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

/* No HTTPS address: the steps beside where the QR will appear. */
.devices-setup {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--space-5);
  align-items: center;
}
.devices-steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: var(--space-3) 0;
  padding-left: var(--space-5);
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.5;
}
.devices-actions { flex-wrap: wrap; gap: var(--space-2); }
.devices-qr-placeholder {
  display: grid;
  place-items: center;
  width: 9.5rem;
  aspect-ratio: 1;
  padding: var(--space-3);
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius);
  color: var(--fg3);
  font-size: var(--text-xs);
  text-align: center;
}

/* Follow the pane, not the viewport: the QR stacks above its text. */
@container (max-width: 560px) {
  .devices-pair, .devices-setup { grid-template-columns: minmax(0, 1fr); }
  .devices-qr { justify-self: center; }
  .devices-qr-placeholder { display: none; }
}
</style>
