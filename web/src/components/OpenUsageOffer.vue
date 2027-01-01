<template>
  <section v-if="prefs?.supported && !prefs.connected && (placement !== 'home' || !prefs.dismissed)"
    class="openusage-offer" :class="placement">
    <h3 :class="{ 'rail-title': placement === 'home' }">{{ prefs.installed ? t('OpenUsage detected') : downloading ? t('Finish setup on your Mac') : t('See your remaining usage') }}</h3>
    <p>{{ intro[0] }}<a href="https://github.com/robinebers/openusage" target="_blank" rel="noopener noreferrer">{{ project }}</a>{{ intro[1] }}</p>
    <div class="offer-actions">
      <template v-if="prefs.installed">
        <button type="button" class="btn-small btn-primary" :disabled="busy" @click="enable(true)">{{ t('Show on Home') }}</button>
        <button v-if="placement !== 'home'" type="button" class="btn-small" :disabled="busy" @click="enable(false)">{{ t('Use on Usage only') }}</button>
      </template>
      <template v-else>
        <a class="btn-small" :class="{ 'btn-primary': !downloading }"
          href="https://github.com/robinebers/openusage/releases/latest" target="_blank" rel="noopener noreferrer"
          @click="downloading = true">{{ placement === 'home' ? t('Download') : t('Download OpenUsage') }}</a>
        <button v-if="downloading || placement !== 'home'" type="button" class="btn-small"
          :class="{ 'btn-primary': downloading }" :disabled="busy" @click="check">
          {{ checking ? t('Checking…') : t('Check again') }}
        </button>
      </template>
      <button v-if="placement === 'home'" type="button" class="btn-small" :disabled="busy"
        @click="store.save({ dismissed: true })">{{ t('Not now') }}</button>
      <button v-else-if="downloading && !prefs.installed" type="button" class="btn-small"
        @click="cancel">{{ t('Cancel') }}</button>
    </div>
    <p role="status">{{ checked && !prefs.installed && !store.prefsError ? t('OpenUsage was not found on your Mac.') : '' }}</p>
    <p v-if="store.saveError && placement !== 'settings'" role="alert">{{ t('Could not save changes. Try again.') }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { t } from '../i18n'
import { useOpenUsageStore } from '../stores/openUsage'

const props = defineProps<{ placement: 'home' | 'usage' | 'settings' }>()
const store = useOpenUsageStore()
const prefs = computed(() => store.prefs)
const router = useRouter()
const downloading = ref(false)
const checking = ref(false)
const checked = ref(false)
// Every translation names OpenUsage; its first mention links to the project.
const project = 'OpenUsage'
const intro = computed(() => {
  const text = prefs.value?.installed
    ? t('Show session and weekly limits from OpenUsage on all devices paired with this workspace.')
    : downloading.value
      ? t('Install OpenUsage on the Mac running Ciaobot, open it and add an account. Then check again.')
      : t('Track subscription limits with OpenUsage on the Mac running Ciaobot.')
  const start = text.indexOf(project)
  return [text.slice(0, start), text.slice(start + project.length)]
})
const busy = computed(() => store.saving || checking.value)

function cancel() {
  downloading.value = false
  checked.value = false
}

async function check() {
  const setup = downloading.value
  checked.value = false
  checking.value = true
  try {
    await store.retry()
    checked.value = setup === downloading.value
  } finally {
    checking.value = false
  }
}

async function enable(home: boolean) {
  const origin = router.currentRoute?.value
  const saved = await store.save({ connected: true, home, dismissed: true })
  if (saved && !home && props.placement === 'settings' && router.currentRoute.value === origin) {
    await router.push('/stats?range=today')
  }
}
</script>

<style scoped>
.openusage-offer { min-width: 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
.home { padding-top: var(--space-3); }
.usage { margin-bottom: var(--space-5); }
.settings { gap: 0; }
h3 { margin: 0; }
h3:not(.rail-title) { font-size: var(--text-base); font-weight: 600; }
p { margin: var(--space-2) 0 0; color: var(--fg2); }
p a { color: inherit; text-decoration: underline; text-underline-offset: 3px; }
p a:hover { color: var(--accent); }
p a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
p:empty { margin: 0; }
p[role="alert"] { color: var(--error-text); }
.offer-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-3); }
.btn-small { min-height: var(--touch); max-width: 100%; white-space: normal; text-align: center; }
/* The Home rail is narrow: tighter buttons share one row, and longer labels still wrap. */
.home .btn-small { flex: 1 1 auto; padding-inline: var(--space-2); }
</style>
