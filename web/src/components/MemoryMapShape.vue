<template>
  <div class="graph" aria-hidden="true">
    <div class="controls"><span class="sk-btn" /><span class="sk-btn" /></div>
    <div class="controls"><span class="sk-input" /><span class="sk-pill" /></div>
    <div class="territory">
      <span class="sk-line sk-line--title" />
      <div class="clusters">
        <div v-for="n in 6" :key="n"><span class="sk-dot" /><span class="sk-line" /></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.graph { padding: var(--space-3) var(--page-inset); display: grid; gap: var(--space-3); }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
.controls :first-child { width: min(60%, 240px); }
.territory { padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius); }
.clusters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(120px, 100%), 1fr)); gap: var(--space-3); }
.clusters > div { display: grid; place-items: center; align-content: center; gap: var(--space-2); min-height: 16vh; }
.clusters .sk-dot { width: 50px; height: 50px; }
.clusters .sk-line { width: 72%; }
</style>
