<script setup lang="ts">
import { t } from '../i18n'
</script>

<template>
  <main class="widget-workspace-unavailable">
    <h1>{{ t('Workspace unavailable') }}</h1>
    <p>{{ t('Edit the widget to choose an available workspace on this server.') }}</p>
    <RouterLink to="/">{{ t('Go to Home') }}</RouterLink>
  </main>
</template>

<style scoped>
.widget-workspace-unavailable {
  max-inline-size: 36rem;
  margin-inline: auto;
  padding: 2rem 1rem;
}
</style>
