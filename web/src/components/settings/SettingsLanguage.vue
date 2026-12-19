<template>
  <div class="card">
    <div class="setting-row setting-row--inline setting-row--flush">
      <label class="routine-name" for="interface-language">{{ t('Interface language') }}</label>
      <div class="settings-control">
        <select id="interface-language" v-model="languagePreference" class="routine-input routine-select">
          <option value="auto">{{ t('Auto (device language)') }}</option>
          <option v-for="(name, code) in languages" :key="code" :value="code" :lang="code">
            {{ name }}
          </option>
        </select>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { languagePreference, languages, t } from '../../i18n'
</script>

<style scoped>
.setting-row--flush {
  border-top: 0;
  padding: 0;
}
#interface-language {
  min-height: var(--touch);
}
</style>
