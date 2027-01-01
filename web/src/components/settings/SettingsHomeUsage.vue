<template>
  <section id="home-usage" class="card" aria-labelledby="home-usage-title">
    <div class="settings-card-header">
      <h2 id="home-usage-title" class="section-title">{{ t('Home') }}</h2>
      <p class="hint">{{ t('These choices apply to this workspace on all paired devices. Hiding a section keeps it available on the Usage page.') }}</p>
    </div>
    <p v-if="store.prefsError" class="hint" role="alert">
      {{ t('Could not load Home settings.') }}
      <button type="button" class="set-link" @click="store.retry()">{{ t('Retry') }}</button>
    </p>
    <SkeletonLoader v-if="!prefs && !store.prefsError" variant="custom" :label="t('Loading Home settings')">
      <div v-for="n in 2" :key="n" class="setting-row setting-row--inline setting-row--toggle">
        <div class="routine-info skeleton-copy">
          <span class="sk-line" style="width: 42%"></span>
          <span class="sk-line sk-line--sub" style="width: 78%"></span>
        </div>
        <span class="sk-pill"></span>
      </div>
    </SkeletonLoader>
    <template v-if="prefs">
      <div class="setting-row setting-row--inline setting-row--toggle">
        <div class="routine-info">
          <span id="home-today-label" class="routine-name">{{ t('Today’s activity') }}</span>
          <span class="routine-detail">{{ [t('Chats opened'), t('Messages sent'), t('Chats archived'), t('Projects worked on'), t('Tokens used')].join(' · ') }}</span>
        </div>
        <SettingsSwitch aria-labelledby="home-today-label" :checked="prefs.today" :disabled="store.saving"
          @toggle="store.save({ today: !prefs.today })" />
      </div>
      <template v-if="prefs.supported">
        <div class="setting-row setting-row--inline setting-row--toggle">
          <div class="routine-info">
            <span id="home-limits-label" class="routine-name">{{ t('Usage remaining') }}</span>
            <span class="routine-detail">{{ t('Session and weekly limits from OpenUsage.') }}</span>
          </div>
          <SettingsSwitch aria-labelledby="home-limits-label" :checked="prefs.home" :disabled="store.saving || !prefs.connected"
            @toggle="store.save({ home: !prefs.home })" />
        </div>
        <OpenUsageOffer v-if="!prefs.connected" placement="settings" class="setting-row" />
        <div v-else class="setting-row" role="group" aria-labelledby="usage-accounts-title">
          <h3 id="usage-accounts-title" class="routine-name">{{ t('OpenUsage accounts') }}</h3>
          <p class="hint">{{ t('Choose which accounts appear on Home and Usage. New accounts start off.') }}</p>
          <SkeletonLoader v-if="store.loading && !store.accounts.length" variant="custom" :label="t('Loading accounts')">
            <div class="account-row"><span class="sk-line" style="width: 42%"></span><span class="sk-pill"></span></div>
          </SkeletonLoader>
          <label v-for="account in store.accounts" :key="account.key" class="account-row">
            <span>{{ account.label }}</span>
            <input type="checkbox" :checked="selected.includes(account.key)" :disabled="store.saving"
              @click.prevent="toggleAccount(account.key)" />
          </label>
          <p v-if="!store.loading && (store.error || !store.accounts.length)" class="hint" role="status">
            {{ store.error ? t('Could not load OpenUsage accounts.') : !prefs.installed
              ? t('OpenUsage was not found on your Mac.') : t('Add an account in OpenUsage on your Mac, then check again.') }}
            <button class="set-link" type="button" :disabled="store.saving" @click="store.retry()">{{ t('Check again') }}</button>
          </p>
        </div>
      </template>
      <p v-if="store.saveError" class="action-result action-result--error" role="alert">{{ t('Could not save changes. Try again.') }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../../i18n'
import { useOpenUsage } from '../../stores/openUsage'
import OpenUsageOffer from '../OpenUsageOffer.vue'
import SkeletonLoader from '../SkeletonLoader.vue'
import SettingsSwitch from './SettingsSwitch.vue'

const store = useOpenUsage('settings')
const prefs = computed(() => store.prefs)
const selected = computed(() => prefs.value?.selected ?? store.accounts.map(account => account.key))

function toggleAccount(key: string) {
  void store.save({ account: key, enabled: !selected.value.includes(key) })
}
</script>

<style scoped>
h3 { margin: 0; }
.skeleton-copy { flex: 1; }
.account-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: var(--touch);
  overflow-wrap: anywhere;
  font-size: var(--text-sm);
}
.account-row input { flex: none; width: 1.25rem; height: 1.25rem; accent-color: var(--accent); }
.sk-pill { width: 36px; height: 20px; }
</style>
