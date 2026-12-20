<script setup lang="ts">
import { t } from '../i18n'
/**
 * A user turn the engine wrote (a finished background run, lost background
 * tasks, an automation run, a resumed task, a webhook event,
 * a retried request), drawn as a collapsed notice instead of a user bubble.
 *
 * ChatPanel draws this once {@link parseInjectedPrompt} has recognised the turn
 * from its recorded origin. The raw prompt stays reachable behind its own
 * toggle, or its own disclosure for a retry. Log paths are plain `a.file-link` markup: ChatPanel's delegated click
 * handler opens them.
 */
import { computed, ref, useId } from 'vue'
import AppIcon from './AppIcon.vue'
import type { AppIconName } from './AppIcon.vue'
import { renderUserMarkdown } from '../lib/safeMarkdown'
import { formatTime } from '../lib/time'
import { summarizeInjectedPrompt } from '../lib/injectedPrompt'
import type { InjectedPrompt } from '../lib/injectedPrompt'

const props = defineProps<{
  prompt: InjectedPrompt
  raw: string
  timestamp?: string
  chatTitle?: string
  schedule?: { id: string; title: string } | null
  knownPaths?: string[]
}>()

const open = ref(false)
const rawOpen = ref(false)
const detailOpen = ref(false)
const bodyId = useId()
const hintId = useId()
const detailId = useId()
const rawId = useId()

const ICONS: Record<InjectedPrompt['kind'], AppIconName> = {
  compaction: 'doc',
  background_run: 'activity',
  cli_task_wake: 'activity',
  schedule: 'clock',
  loop: 'clock',
  task_resume: 'doc',
  webhook: 'comment',
  retry: 'activity',
  retry_scheduled: 'clock',
  restart_resume: 'activity',
  chat_action: 'activity',
  loop_stop: 'clock',
  error: 'activity',
  handover: 'activity',
}

const summary = computed(() => summarizeInjectedPrompt(props.prompt, props.chatTitle, t))
const icon = computed(() => ICONS[props.prompt.kind])
// A notice the engine did not write (a provider's own shell) has no prompt to show.
const hasRawToggle = computed(() =>
  props.raw.length > 0 &&
  ['background_run', 'cli_task_wake', 'schedule', 'loop', 'webhook'].includes(props.prompt.kind),
)
const md = (text: string) => renderUserMarkdown(text, props.knownPaths ?? [])
</script>

<template>
  <section class="injected-card" :class="`injected-card--${prompt.kind}`" :aria-label="summary.label">
    <div class="injected-card-head">
      <button
        type="button"
        class="injected-card-toggle"
        :aria-expanded="open ? 'true' : 'false'"
        :aria-controls="bodyId"
        :aria-describedby="!open && summary.hint ? hintId : undefined"
        @click="open = !open"
      >
        <AppIcon :name="icon" :size="14" />
        <span class="injected-card-kind">{{ summary.label }}</span>
        <span v-if="summary.facts" class="injected-card-facts">· {{ summary.facts }}</span>
        <span v-if="summary.tone && prompt.kind !== 'background_run'" class="injected-pill" :class="`injected-pill--${summary.tone}`">{{ t(summary.tone) }}</span>
        <svg class="injected-card-chevron" :class="{ open }" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
      </button>
      <router-link
        v-if="prompt.kind === 'schedule' && schedule?.id"
        class="injected-card-link"
        :to="`/schedules/${schedule.id}`"
      >{{ schedule.title }}</router-link>
      <time v-if="timestamp" class="injected-card-time" :datetime="timestamp">{{ formatTime(timestamp) }}</time>
    </div>

    <p v-if="!open && summary.hint" :id="hintId" class="injected-card-hint" :role="prompt.kind === 'error' ? 'status' : undefined">{{ summary.hint }}</p>

    <!-- Recovery actions stay reachable while the card is collapsed. -->
    <div v-if="$slots.actions" class="injected-card-actions"><slot name="actions" /></div>

    <div v-if="open" :id="bodyId" class="injected-card-body">
      <div v-if="prompt.kind === 'compaction'" class="injected-card-prose" tabindex="0" role="region" :aria-label="t('Conversation summary')" v-html="md(prompt.text)"></div>
      <template v-if="prompt.kind === 'background_run'">
        <ul class="injected-card-runs">
          <li v-for="(run, idx) in prompt.runs" :key="`${run.runId}-${idx}`">
            <div class="injected-card-run-head">
              <span v-if="run.verdict !== 'unknown'" class="injected-pill" :class="`injected-pill--${run.verdict}`">{{ t(run.verdict) }}</span>
              <strong>{{ run.label }}</strong>
              <code class="injected-card-id">{{ run.runId }}</code>
              <span v-if="run.exitCode !== null" class="injected-card-muted">{{ t('exit {code}').replace('{code}', String(run.exitCode)) }}</span>
            </div>
            <p v-if="run.error" class="injected-card-error">{{ run.error }}</p>
            <p v-if="run.logPath" class="injected-card-log">
              {{ t('Log:') }} <a class="file-link" href="#" :data-file-path="run.logPath">{{ run.logPath }}</a>
            </p>
            <pre
              v-if="run.tail.length"
              class="injected-card-tail"
              tabindex="0"
              role="region"
              :aria-label="t('Last {n} lines of {label}').replace('{n}', String(run.tail.length)).replace('{label}', () => run.label)"
            >{{ run.tail.join('\n') }}</pre>
            <p v-else-if="run.logPath" class="injected-card-muted">{{ t('No output.') }}</p>
          </li>
        </ul>
      </template>

      <template v-else-if="prompt.kind === 'cli_task_wake'">
        <ul class="injected-card-runs">
          <li v-for="task in prompt.tasks" :key="task.taskId">
            <strong>{{ task.type }}</strong>: {{ task.description }}
            <code class="injected-card-id">{{ task.taskId }}</code>
            <div v-if="task.command"><code>{{ task.command }}</code></div>
          </li>
        </ul>
      </template>

      <template v-else-if="prompt.kind === 'schedule'">
        <!-- eslint-disable-next-line vue/no-v-html -- renderUserMarkdown is the transcript's sanitising renderer -->
        <div class="injected-card-prose" tabindex="0" role="region" :aria-label="t('Injected request')" v-html="md(prompt.prompt)"></div>
        <template v-if="prompt.command">
          <button
            type="button"
            class="injected-card-detail-toggle"
            :aria-expanded="detailOpen ? 'true' : 'false'"
            :aria-controls="detailId"
            @click="detailOpen = !detailOpen"
          >
            {{ t('Command output') }}
            <span
              class="injected-pill"
              :class="`injected-pill--${summary.tone}`"
            >{{ prompt.command.timedOut ? t('timed out') : t('exit {code}').replace('{code}', String(prompt.command.exitCode)) }}</span>
            <code class="injected-card-command">{{ prompt.command.command }}</code>
          </button>
          <pre v-if="detailOpen" :id="detailId" class="injected-card-output" tabindex="0" role="region" :aria-label="t('Command output')">{{ prompt.command.output }}</pre>
        </template>
      </template>

      <template v-else-if="prompt.kind === 'loop'">
        <!-- eslint-disable-next-line vue/no-v-html -- renderUserMarkdown is the transcript's sanitising renderer -->
        <div class="injected-card-prose" tabindex="0" role="region" :aria-label="t('Loop prompt')" v-html="md(prompt.prompt)"></div>
        <!-- A loop's wake is not stamped onto its chat, so the card links the
             Loops page rather than one entry. -->
        <p class="injected-card-note"><router-link class="injected-card-link" to="/automations/loops">{{ t('Open Loops') }}</router-link></p>
      </template>

      <template v-else-if="prompt.kind === 'webhook'">
        <!-- eslint-disable-next-line vue/no-v-html -- renderUserMarkdown is the transcript's sanitising renderer -->
        <div class="injected-card-prose" tabindex="0" role="region" :aria-label="t('Injected instructions')" v-html="md(prompt.instructions)"></div>
        <template v-if="prompt.event">
          <button
            type="button"
            class="injected-card-detail-toggle"
            :aria-expanded="detailOpen ? 'true' : 'false'"
            :aria-controls="detailId"
            @click="detailOpen = !detailOpen"
          >{{ t('Event') }}</button>
          <pre v-if="detailOpen" :id="detailId" class="injected-card-output" tabindex="0" role="region" :aria-label="t('Webhook event')">{{ prompt.event }}</pre>
        </template>
      </template>

      <template v-else-if="prompt.kind === 'task_resume'">
        <p v-if="prompt.previousState">{{ t('The previous attempt ended as {state}.').replace('{state}', prompt.previousState) }}</p>
        <!-- eslint-disable-next-line vue/no-v-html -- renderUserMarkdown is the transcript's sanitising renderer -->
        <div class="injected-card-prose" tabindex="0" role="region" :aria-label="t('Injected request')" v-html="md(raw)"></div>
      </template>

      <!-- A retry repeats the request that is already in the transcript, so
           the card says what happened and keeps the request one disclosure
           away. The generic full-prompt toggle stays out: it would show the
           same words a second time. -->
      <template v-else-if="prompt.kind === 'retry'">
        <p class="injected-card-note">{{ t('This turn repeats the request above unchanged.') }}</p>
        <details class="injected-card-original">
          <summary>{{ t('Show original request') }}</summary>
          <!-- eslint-disable-next-line vue/no-v-html -- renderUserMarkdown is the transcript's sanitising renderer -->
          <div class="injected-card-prose" tabindex="0" role="region" :aria-label="t('Original request')" v-html="md(raw)"></div>
        </details>
      </template>

      <template v-else-if="prompt.kind === 'restart_resume'">
        <p class="injected-card-note">{{ t('Ciaobot restarted while the previous turn was running, so it asked the agent to continue where it left off.') }}</p>
      </template>

      <template v-else-if="prompt.kind === 'retry_scheduled'">
        <p class="injected-card-note">{{ t('A retry is scheduled.') }}</p>
      </template>

      <template v-else-if="prompt.kind === 'chat_action'">
        <p class="injected-card-note">{{ t('You finished what this chat was waiting for, so Ciaobot asked the agent to continue.') }}</p>
      </template>

      <template v-else-if="prompt.kind === 'loop_stop'">
        <p class="injected-card-note">{{ prompt.text }}</p>
      </template>

      <!-- The pack is the exact text the new provider received, kept one
           disclosure away so the reader can check what it was given. -->
      <template v-else-if="prompt.kind === 'handover'">
        <p class="injected-card-note">{{ prompt.sent ? t('The new agent starts a fresh session with the recent messages above as context.') : t('For privacy, chat history omits the context sent to the new agent.') }}</p>
        <details v-if="prompt.sent" class="injected-card-original">
          <summary>{{ t('Show what the agent received') }}</summary>
          <pre class="injected-card-raw" tabindex="0" role="region" :aria-label="t('What the agent received')">{{ prompt.sent }}</pre>
        </details>
      </template>

      <template v-else-if="prompt.kind === 'error'">
        <p class="injected-card-note">{{ prompt.copy }}</p>
        <!-- eslint-disable-next-line vue/no-v-html -- renderUserMarkdown is the transcript's sanitising renderer -->
        <div class="injected-card-prose" tabindex="0" role="region" :aria-label="t('Error message')" v-html="md(prompt.text)"></div>
      </template>

      <template v-if="hasRawToggle">
        <button
          type="button"
          class="injected-card-raw-toggle"
          :aria-expanded="rawOpen ? 'true' : 'false'"
          :aria-controls="rawId"
          @click="rawOpen = !rawOpen"
        >{{ rawOpen ? t('Hide full prompt') : t('Show full prompt') }}</button>
        <pre v-if="rawOpen" :id="rawId" class="injected-card-raw" tabindex="0" role="region" :aria-label="t('Full prompt')">{{ raw }}</pre>
      </template>
    </div>
  </section>
</template>

<style scoped>
.injected-card {
  min-width: 0;
  padding: 4px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: transparent;
  color: var(--fg2);
  font-size: var(--text-sm);
  text-align: left;
}
.injected-card--error { border-color: color-mix(in srgb, var(--error) 40%, var(--border)); }
.injected-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.injected-card-toggle,
.injected-card-detail-toggle,
.injected-card-raw-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.injected-card-toggle { flex: 1 1 auto; }
.injected-card-toggle:hover,
.injected-card-detail-toggle:hover,
.injected-card-raw-toggle:hover { color: var(--fg); }
.injected-card-toggle:focus-visible,
.injected-card-detail-toggle:focus-visible,
.injected-card-raw-toggle:focus-visible,
.injected-card-link:focus-visible,
.injected-card-prose:focus-visible,
.injected-card-tail:focus-visible,
.injected-card-output:focus-visible,
.injected-card-raw:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.injected-card-kind { font-weight: 600; color: var(--fg); white-space: nowrap; }
.injected-card-facts {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.injected-card-toggle > svg { flex: none; }
.injected-card-chevron {
  flex: none;
  margin-left: auto;
  color: var(--fg3);
  transition: transform 0.12s ease;
}
.injected-card-chevron.open { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) {
  .injected-card-chevron { transition: none; }
}
.injected-card-link {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--accent);
}
.injected-card-time {
  margin-left: auto;
  color: var(--fg3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.injected-card-body {
  padding: 4px 0 8px;
  border-top: 1px solid var(--border);
  overflow-wrap: anywhere;
}
.injected-card-runs { margin: 8px 0 0; padding: 0; list-style: none; }
.injected-card-runs li + li { margin-top: 12px; }
.injected-card-run-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.injected-card-id { font-family: var(--font-mono); font-size: var(--text-xs); color: var(--fg3); }
.injected-card-command {
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  text-align: left;
}
.injected-card-muted { color: var(--fg3); }
.injected-card-error { margin: 4px 0 0; color: var(--error-text); }
.injected-card-hint {
  margin: 0 0 8px;
  color: var(--error-text);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.injected-card-actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 0 8px; }
/* An error card reads as a notice: its failure line is body text, and its
   actions stack under the retry state. Other card kinds keep the rules above. */
.injected-card--error .injected-card-hint {
  margin-bottom: var(--space-2);
  color: var(--fg);
  font-family: inherit;
  font-size: var(--text-sm);
}
.injected-card--error .injected-card-actions { flex-direction: column; gap: var(--space-2); padding-bottom: var(--space-2); }
.injected-card-actions :slotted(.retry-btn) { margin-top: 0; }
.injected-card-log { margin: 4px 0 0; }
.injected-card-prose { max-height: 320px; overflow: auto; margin-top: 8px; line-height: 1.5; }
.injected-card-prose :deep(> :first-child) { margin-top: 0; }
.injected-card-prose :deep(> :last-child) { margin-bottom: 0; }
.injected-card-note { margin: 8px 0 0; line-height: 1.5; }
.injected-card-original { margin-top: 4px; }
.injected-card-original > summary {
  /* list-item keeps the native disclosure triangle, the only cue it opens. */
  display: list-item;
  min-height: 32px;
  padding: 4px 0;
  border-radius: var(--radius-xs);
  color: var(--fg2);
  font-size: var(--text-sm);
  cursor: pointer;
}
.injected-card-original > summary:hover { color: var(--fg); }
.injected-card-original > summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.injected-pill {
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.injected-pill--ok {
  border: 1px solid color-mix(in srgb, var(--success) 45%, var(--border));
  background: color-mix(in srgb, var(--success) 12%, transparent);
}
.injected-pill--cancelled {
  border: 1px solid color-mix(in srgb, var(--warning) 45%, var(--border));
  background: color-mix(in srgb, var(--warning) 12%, transparent);
}
.injected-pill--failed {
  border: 1px solid color-mix(in srgb, var(--error) 45%, var(--border));
  background: color-mix(in srgb, var(--error) 12%, transparent);
}
pre {
  margin: 8px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg2);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.injected-card-tail,
.injected-card-output { max-height: 240px; overflow: auto; }
.injected-card-raw { max-height: 360px; overflow: auto; }
@media (pointer: coarse) {
  .injected-card-toggle,
  .injected-card-detail-toggle,
  .injected-card-raw-toggle,
  .injected-card-link {
    min-height: var(--touch);
  }
  .injected-card-link { display: inline-flex; align-items: center; }
  .injected-card-original > summary { min-height: var(--touch); padding: 12px 0; }
}
</style>
