<script setup lang="ts">
import { languagePreference, languages, t } from '../i18n'
</script>

<template>
  <select v-model="languagePreference" class="interface-language">
    <option value="auto">{{ t('Auto (device language)') }}</option>
    <option v-for="(name, code) in languages" :key="code" :value="code" :lang="code">
      {{ name }}
    </option>
  </select>
</template>

<style scoped>
select.interface-language { min-height: var(--touch); max-width: 100%; }
</style>
