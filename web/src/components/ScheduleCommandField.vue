<template>
  <div class="command-field">
    <label :for="id">{{ t('Command (optional)') }}</label>
    <input
      :id="id"
      v-model="command"
      class="schedule-command"
      type="text"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      :aria-describedby="`${id}-hint`"
    />
    <p :id="`${id}-hint`" class="command-hint">{{ t('Runs before the prompt. If it succeeds and prints nothing, no chat opens and no tokens are used.') }}</p>
    <details class="command-help">
      <summary>{{ t('How commands work') }}</summary>
      <p>{{ t('Use a command to check whether there is anything to do. The result decides what happens next:') }}</p>
      <ul>
        <li>{{ t('It succeeds and prints nothing: the run is done.') }}</li>
        <li>{{ t('It prints something: the prompt runs with that text added.') }}</li>
        <li>{{ t('It fails: the prompt runs with the error added.') }}</li>
      </ul>
      <p>{{ t('It runs in the workspace folder on the computer running Ciaobot. It does not ask for permission, and stops after 10 minutes.') }}</p>
      <p>{{ t('For example, this only continues when a pull request is waiting for your review:') }}</p>
      <pre><code>{{ EXAMPLE }}</code></pre>
      <p>{{ t('You can also ask in a chat for an automation with a command.') }}</p>
    </details>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'

defineProps<{ id: string }>()
const command = defineModel<string>({ required: true })
const EXAMPLE = "gh search prs --review-requested=@me --state=open --json title,url --jq '.[] | .title + \" \" + .url'"
</script>

<style scoped>
.command-field { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; }
.schedule-command {
  box-sizing: border-box;
  width: 100%;
  min-height: var(--touch);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: var(--text-base);
}
.command-field :is(p, ul) { margin: 0; }
.command-help summary { cursor: pointer; padding-block: var(--space-3); }
.command-help summary:hover { color: var(--fg); }
.command-help[open] > :not(summary) { margin-bottom: var(--space-3); }
.command-help ul { padding-left: var(--space-5); }
.command-help pre { margin: 0; padding: var(--space-3); border-radius: var(--radius); background: var(--bg2); color: var(--fg); font-family: var(--font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
