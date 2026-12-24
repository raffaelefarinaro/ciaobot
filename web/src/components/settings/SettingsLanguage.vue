<template>
  <div class="setting-row setting-row--inline">
    <label class="routine-name" for="interface-language">{{ t('Interface language') }}</label>
    <div class="settings-control">
      <InterfaceLanguageSelect id="interface-language" class="routine-input routine-select" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import InterfaceLanguageSelect from '../InterfaceLanguageSelect.vue'
</script>
