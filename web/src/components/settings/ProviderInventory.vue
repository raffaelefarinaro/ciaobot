<template>
  <section class="inventory" :aria-label="t('OpenCode configured providers')">
    <p class="hint inventory-note">{{ t('OpenCode lists configured providers without checking their credentials.') }}</p>
    <p v-if="!inventory" class="hint">{{ t('Provider inventory unavailable on this engine.') }}</p>
    <p v-else-if="inventory.status === 'unknown'" class="hint inventory-notice">{{ t('OpenCode could not report its configured providers.') }}</p>
    <p v-else-if="inventory.status === 'partial'" class="hint inventory-notice">{{ t('Some providers may be missing from this inventory.') }}</p>
    <p v-else-if="!inventory.providers.length" class="hint">{{ t('No configured providers reported.') }}</p>
    <ul v-if="inventory && inventory.status !== 'unknown' && inventory.providers.length" class="inventory-list set-list">
      <CollapsibleRoot
        v-for="provider in inventory.providers"
        :key="provider.id"
        as="li"
        class="set-row"
        :unmount-on-hide="false"
      >
        <div class="set-row-head inventory-row-head">
          <div class="set-row-main">
            <div class="inventory-name">
              <span class="set-row-title">{{ provider.name }}</span>
              <span class="set-tag inventory-id">{{ provider.id }}</span>
            </div>
            <p class="set-row-sub inventory-status">{{ provider.auth_types.map(methodLabel).join(', ') }} · {{ t('Configured') }}</p>
          </div>
          <CollapsibleTrigger
            v-if="command"
            class="set-link set-link--quiet provider-action provider-disclosure"
            :aria-label="t('Reconnect {provider}').replace('{provider}', () => `${provider.name} (${provider.id})`)"
          >{{ t('Reconnect') }}</CollapsibleTrigger>
        </div>
        <CollapsibleContent v-if="command">
          <SignInGuidance :workspace="workspace" :command="command" :note="t(note)" :context="`${provider.name} (${provider.id})`" />
        </CollapsibleContent>
      </CollapsibleRoot>
    </ul>
    <CollapsibleRoot v-if="command" class="inventory-connect" :unmount-on-hide="false">
      <CollapsibleTrigger class="btn-small provider-action">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <path d="M8 3v10M3 8h10" />
        </svg>
        {{ t('Connect provider') }}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <SignInGuidance :workspace="workspace" :command="command" :note="t(note)" :context="t('a provider')" />
      </CollapsibleContent>
    </CollapsibleRoot>
  </section>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from 'reka-ui'
import SignInGuidance from './ProviderSignInGuidance.vue'

export interface ProviderInventoryData {
  status: 'complete' | 'partial' | 'unknown'
  providers: {
    id: string
    name: string
    auth_types: ('oauth' | 'api_key' | 'environment' | 'unknown')[]
    configured: true
    verified: null
  }[]
}

// The OpenCode row's own sign-in command, from the connection payload. Absent
// when no OpenCode row was reported, so no sign-in guidance is offered.
defineProps<{ inventory?: ProviderInventoryData, workspace: string, command?: string }>()

const note = "Run this command yourself on the engine's computer and choose the provider in OpenCode. The command does not preselect one. OpenCode must be installed and available on your PATH."

function methodLabel(method: string): string {
  if (method === 'oauth') return 'OAuth'
  if (method === 'api_key') return t('API key')
  if (method === 'environment') return t('Environment')
  return t('Unknown')
}
</script>

<style scoped>
.inventory { min-width: 0; padding-block: var(--space-2); }
.inventory-note {
  max-width: 70ch;
  color: var(--fg3);
  margin-bottom: var(--space-3);
}
.inventory-list { list-style: none; padding: 0; margin: var(--space-2) 0 0; }
.inventory-row-head { flex-wrap: wrap; justify-content: space-between; padding-block: var(--space-3); }
.inventory-row-head > .set-row-main { flex: 1 1 12rem; }
.inventory-row-head > .provider-disclosure { margin-inline-start: auto; }
.inventory-name {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-1) var(--space-2);
}
.inventory-name > * { overflow-wrap: anywhere; white-space: normal; }
.inventory-id {
  flex: 0 1 auto;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 400;
  color: var(--fg3);
}
.inventory-status {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-1);
  font-size: var(--text-sm);
}
/* The dot carries the state beside its words: success for a configured row,
   warning where the inventory itself is incomplete or unreadable. */
.inventory-status::before,
.inventory-notice::before {
  content: '';
  display: inline-block;
  flex: 0 0 0.45em;
  width: 0.45em;
  height: 0.45em;
  margin-inline-end: var(--space-2);
  border-radius: 50%;
  background: var(--success);
}
.inventory-notice::before { background: var(--warning); }
.inventory-status::before { margin-inline-end: 0; }
.inventory-connect { margin-top: var(--space-3); }
</style>
