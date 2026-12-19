<template>
  <div class="card">
    <div class="setting-row setting-row--inline setting-row--flush">
      <label class="routine-name" for="interface-language">{{ t('Interface language') }}</label>
      <div class="settings-control">
        <InterfaceLanguageSelect id="interface-language" class="routine-input routine-select" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import InterfaceLanguageSelect from '../InterfaceLanguageSelect.vue'
</script>

<style scoped>
.setting-row--flush {
  border-top: 0;
  padding: 0;
}
</style>
