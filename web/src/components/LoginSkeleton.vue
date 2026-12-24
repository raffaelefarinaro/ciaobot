<script setup lang="ts">
import { t } from '@/i18n'
</script>

<template>
  <div class="login-loading" role="status" :aria-label="t('Loading…')">
    <div aria-hidden="true">
      <span class="sk-line sk-line--title" />
      <span class="sk-line sk-line--sub" />
      <span class="sk-line sk-line--label" />
      <span class="sk-input" />
      <span class="sk-btn" />
    </div>
  </div>
</template>

<style scoped>
.login-loading { display: grid; place-items: center; height: 100dvh; padding: var(--space-5); }
.login-loading div {
  width: min(100%, 680px);
  display: grid;
  gap: var(--space-4);
  padding: var(--space-5);
  background: var(--bg2);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
}
.sk-input, .sk-btn { height: var(--touch); }
</style>
