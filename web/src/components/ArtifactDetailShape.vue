<template>
  <div class="detail" aria-hidden="true">
    <div class="actions">
      <span class="sk-btn" />
      <div class="identity"><span class="sk-line sk-line--title" /><span class="sk-line sk-line--sub" /></div>
      <div class="tools"><span v-for="n in 3" :key="n" class="sk-btn" /></div>
    </div>
    <div class="sk-block" />
  </div>
</template>

<style scoped>
.detail { container-type: inline-size; }
.actions, .tools { display: flex; align-items: center; gap: var(--space-2); }
.actions { flex-wrap: wrap; padding: var(--space-2) var(--space-4); }
.identity { flex: 1; display: grid; gap: var(--space-2); }
.tools { justify-content: flex-end; }
.sk-btn { width: var(--touch); height: var(--touch); }
.tools .sk-btn + .sk-btn { width: 5rem; }
.sk-block { height: 65dvh; }
@container (max-width: 740px) {
  .tools { width: 100%; }
}
</style>
