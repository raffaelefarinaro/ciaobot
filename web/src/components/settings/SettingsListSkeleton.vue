<template>
  <!--
    A Settings card's first-load shape. Each variant draws the boxes the loaded
    card draws, using that card's own layout classes where they are shared
    (settingsPanels.css) and the same dimensions where the card owns its rules.
    There is deliberately no generic "tile + title + button" row: a skill is a
    chevron and a name, a health check is a dot and a sentence, a login state is
    a key/value row, a backup is a status line, and a shared brain or archived
    workspace is its own row.
  -->
  <SkeletonLoader :label="label" variant="custom">
    <div v-if="variant === 'fields'" class="settings-form-panel" data-sk-fields>
      <div v-for="n in count" :key="n" class="settings-field">
        <span class="ws-label"><span class="sk-line sk-line--label"></span></span>
        <span class="sk-input"></span>
      </div>
      <div class="action-row settings-actions" data-sk-fields-actions>
        <span class="sk-btn"></span>
      </div>
    </div>

    <div v-else-if="variant === 'health'" class="health-list" data-sk-health>
      <div v-for="n in count" :key="n" class="health-row" data-sk-health-row>
        <span class="health-dot"></span>
        <div class="health-main">
          <div class="health-title-row">
            <span class="health-title"><span class="sk-line sk-line--title" style="width: 34%"></span></span>
            <span class="health-path"><span class="sk-line sk-line--sub" style="width: 96px"></span></span>
          </div>
          <p class="hint hint--compact"><span class="sk-line sk-line--sub" style="width: 68%"></span></p>
        </div>
      </div>
    </div>

    <div v-else-if="variant === 'assets'" class="skill-list" data-sk-assets>
      <div v-for="n in count" :key="n" class="skill-row" data-sk-asset-row>
        <div class="skill-main">
          <div class="skill-title-row">
            <span class="sk-chevron"></span>
            <span class="skill-name"><span class="sk-line sk-line--title" style="width: 30%"></span></span>
            <span class="skill-badges">
              <span class="sk-pill sk-pill--tag"></span>
              <span class="sk-line sk-line--sub" style="width: 24px"></span>
            </span>
          </div>
          <p class="skill-description"><span class="sk-line sk-line--sub" style="width: 62%"></span></p>
        </div>
      </div>
    </div>

    <div v-else-if="variant === 'skills'" class="skills-skeleton" data-sk-skills>
      <div
        v-for="section in 2"
        :key="section"
        class="skill-section"
        :class="{ 'skill-section--spaced': section === 2 }"
        data-sk-skill-section
      >
        <p class="subsection-title subsection-title--spaced" data-sk-skill-heading>
          <span class="sk-line sk-line--sub" style="width: 96px"></span>
        </p>
        <div class="skill-list skill-list--section">
          <div v-for="n in Math.max(1, Math.ceil(count / 2))" :key="n" class="skill-row" data-sk-asset-row>
            <div class="skill-main">
              <div class="skill-title-row">
                <span class="sk-chevron"></span>
                <span class="skill-name"><span class="sk-line sk-line--title" style="width: 30%"></span></span>
                <span class="skill-badges">
                  <span class="sk-pill sk-pill--tag"></span>
                  <span class="sk-line sk-line--sub" style="width: 24px"></span>
                </span>
              </div>
              <p class="skill-description"><span class="sk-line sk-line--sub" style="width: 62%"></span></p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-else-if="variant === 'login'" class="login-rows" data-sk-login>
      <div class="login-row" data-sk-login-row>
        <span class="login-key"><span class="sk-line sk-line--label"></span></span>
        <span class="login-value">
          <span class="sk-login-state">
            <span class="sk-login-dot"></span>
            <span class="sk-line" style="width: 88px"></span>
          </span>
          <span class="sk-login-detail"><span class="sk-line sk-line--sub" style="width: 62%"></span></span>
        </span>
        <span class="login-end"><span class="sk-btn"></span></span>
      </div>
    </div>

    <div v-else-if="variant === 'backup'" class="sk-backup-status" data-sk-backup>
      <p class="sk-backup-state-line">
        <span class="sk-backup-dot"></span>
        <span class="sk-line" style="width: 112px"></span>
      </p>
      <p class="sk-backup-detail"><span class="sk-line sk-line--sub" style="width: 52%"></span></p>
      <p class="sk-backup-detail"><span class="sk-line sk-line--sub" style="width: 44%"></span></p>
      <p class="sk-backup-detail"><span class="sk-line sk-line--sub" style="width: 36%"></span></p>
    </div>

    <ul v-else-if="variant === 'brains'" class="shared-brain-list" data-sk-brains>
      <li v-for="n in count" :key="n" class="shared-brain-row" data-sk-brain-row>
        <div class="shared-brain-head">
          <p class="shared-brain-name"><span class="sk-line sk-line--title" style="width: 28%"></span></p>
          <div class="shared-brain-actions">
            <span class="sk-line sk-line--sub" style="width: 44px"></span>
            <span class="sk-line sk-line--sub" style="width: 38px"></span>
          </div>
        </div>
        <p class="shared-brain-identity"><span class="sk-line sk-line--sub" style="width: 54%"></span></p>
        <p class="shared-brain-path"><span class="sk-line sk-line--sub" style="width: 66%"></span></p>
        <p class="shared-brain-kind"><span class="sk-line sk-line--sub" style="width: 32%"></span></p>
        <p class="shared-brain-status"><span class="sk-line sk-line--sub" style="width: 46%"></span></p>
      </li>
    </ul>

    <ul v-else-if="variant === 'archived'" class="archived-list" data-sk-archived>
      <li v-for="n in count" :key="n" class="archived-item" data-sk-archived-row>
        <div class="archived-item-text">
          <p class="workspace-title"><span class="sk-line sk-line--title" style="width: 24%"></span></p>
          <p class="hint hint--compact"><span class="sk-line sk-line--sub" style="width: 58%"></span></p>
        </div>
        <span class="sk-btn"></span>
      </li>
    </ul>

    <template v-else-if="variant === 'mcp'">
      <div v-for="n in count" :key="n" class="mcp-open" data-sk-mcp-row>
        <span class="sk-btn" style="width: 184px"></span>
      </div>
    </template>
  </SkeletonLoader>
</template>

<script setup lang="ts">
import SkeletonLoader from '../SkeletonLoader.vue'

withDefaults(defineProps<{
  /** What is loading, as a screen reader should hear it. */
  label: string
  /** How many rows or fields. */
  count?: number
  /**
   * The loaded card's own shape: a form's field stack, a health list, a flat
   * asset list (subagents/commands), the sectioned skills list, the sign-in
   * row, the backup status, the shared-brain rows, the archived-workspace rows
   * or the MCP buttons. Required so a new caller cannot silently inherit
   * another card's shape.
   */
  variant: 'fields' | 'health' | 'assets' | 'skills' | 'login' | 'backup' | 'brains' | 'archived' | 'mcp'
}>(), { count: 3 })
</script>

<style scoped src="./settingsPanels.css"></style>

<style scoped>
/* A placeholder row is not a control: the loaded skill row is clickable, the
   skeleton must not look as if it is. */
.skill-row { cursor: default; }
.skill-list--section { margin-bottom: var(--space-4); }
.skill-section--spaced { margin-top: var(--space-5); }
.subsection-title--spaced { margin-bottom: var(--space-2); }
/* The access form's actual container: settingsPanels.css supplies the panel's
   gap (8px), padding (12px) and outer margin (12px 0 16px). The control heights
   match the loaded routine-input and the action row's btn-small. */
.settings-form-panel .sk-input { height: 38px; }
.settings-actions .sk-btn { width: 150px; height: 34px; }
.sk-chevron {
  width: 7px;
  height: 10px;
  flex: 0 0 auto;
  border-radius: 1px;
  background: var(--bg3);
  opacity: 0.85;
}

/* Workspace health: a dot, a title/path row and one muted sentence. */
.health-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.health-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.health-dot {
  width: 9px;
  height: 9px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--bg3);
  flex: 0 0 auto;
}
.health-main { min-width: 0; flex: 1 1 auto; }
.health-title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.health-title { font-weight: 700; color: var(--fg); }
.health-path {
  min-width: 0;
  color: var(--fg2);
  font-family: var(--font-mono, var(--font));
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Start at sign-in: the one key/value row. */
.login-rows { border-top: 1px solid var(--border); }
.login-row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
  min-height: var(--touch);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm);
}
.login-key { width: 116px; flex: none; }
.login-value {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sk-login-state { display: inline-flex; align-items: center; gap: var(--space-2); }
.sk-login-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--bg3);
}
.sk-login-detail { display: block; }
.login-end { flex: none; margin-left: auto; }
@container (max-width: 720px) {
  .login-row { flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
  .login-key { width: auto; }
  .login-value { flex-basis: 100%; order: 3; }
  .login-end { flex: 1 1 100%; margin-left: 0; order: 4; }
  .login-end > .sk-btn { width: 100%; }
}

/* Memory backup: the online-copy state and its detail lines. */
.sk-backup-status {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  border-top: 1px solid var(--border);
  padding-top: var(--space-3);
}
.sk-backup-status p { margin: 0; }
.sk-backup-state-line {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.sk-backup-dot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: var(--bg3);
}
.sk-backup-detail { color: var(--fg3); font-size: var(--text-sm); line-height: 1.5; max-width: 68ch; }

/* Shared brains: bordered rows, a name/actions head, then identity/path/kind/status. */
.shared-brain-list { list-style: none; margin: var(--space-2) 0 0; padding: 0; display: grid; gap: var(--space-3); }
.shared-brain-row {
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  min-width: 0;
}
.shared-brain-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.shared-brain-actions { display: flex; flex-wrap: wrap; gap: var(--space-3); }
.shared-brain-name { margin: 0; font-size: var(--text-sm); font-weight: 600; overflow-wrap: anywhere; }
.shared-brain-identity,
.shared-brain-path {
  margin: var(--space-1) 0 0;
  color: var(--fg2);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.shared-brain-path { font-family: var(--font-mono); }
.shared-brain-kind { margin: var(--space-1) 0 0; color: var(--fg2); font-size: var(--text-xs); }
.shared-brain-status { margin: var(--space-2) 0 0; font-size: var(--text-sm); line-height: 1.5; overflow-wrap: anywhere; }

/* Archived workspaces: a title and its archived line, with Restore on the right. */
.archived-list {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 1px solid var(--border);
}
.archived-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 52px;
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--border);
}
.archived-item-text { display: flex; flex-direction: column; gap: var(--space-1); min-width: 0; }
.archived-item-text p { margin: 0; }
.workspace-title { margin: 0; color: var(--fg); font-size: var(--text-base); font-weight: 600; }
.archived-item .sk-btn { flex: 0 0 auto; height: 34px; }
@container (max-width: 720px) {
  .archived-item { flex-direction: column; align-items: stretch; }
}

/* MCP: one launch button per provider that has a command. */
.mcp-open { display: flex; flex-direction: column; align-items: flex-start; gap: var(--space-2); margin-top: var(--space-3); }
.mcp-open .sk-btn { height: 34px; }
@media (pointer: coarse) {
  .settings-actions .sk-btn,
  .mcp-open .sk-btn,
  .archived-item .sk-btn {
    height: var(--touch);
    min-height: var(--touch);
  }
}
</style>
