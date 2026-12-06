<template>
  <!--
    The Chat providers card's first-load shape: the same card, header, verify
    note and one row per provider the page will draw — each head carrying the
    name/version pair on the left and the state pill, Verify and ⋯ on the
    right. OpenCode is the second provider row (provider_registry's stable
    Claude, OpenCode, Codex order), so its row reserves the provider inventory
    (three inventory rows and Connect provider) in that position; every row
    reserves its inline defaults, because those are the boxes that appear
    under them. The dimensions come from settingsPanels.css (.set-row-head,
    .set-row-title, .set-subrow), the same rules the loaded page uses.
  -->
  <SkeletonLoader label="Loading providers" variant="custom">
    <div class="card providers-skeleton">
      <div class="settings-card-header">
        <p class="section-title"><span class="sk-line" style="width: 120px"></span></p>
        <div class="hint">
          <span class="sk-line sk-line--sub" style="width: 72%"></span>
          <span class="sk-line sk-line--sub" style="width: 58%"></span>
          <span class="sk-line sk-line--sub" style="width: 64%"></span>
        </div>
      </div>

      <p class="hint provider-verify-note">
        <span class="sk-line sk-line--sub" style="width: 46%"></span>
      </p>

      <div class="provider-connections set-list">
        <div
          v-for="n in 3"
          :key="n"
          class="set-row sk-provider-row"
          data-sk-provider
        >
          <div class="set-row-head provider-row-head">
            <div class="routine-info set-row-main">
              <span class="routine-name set-row-title"><span class="sk-line sk-line--title" style="width: 34%"></span></span>
              <p class="set-row-sub provider-connection-detail">
                <span class="sk-line sk-line--sub" style="width: 42%"></span>
              </p>
            </div>
            <div class="set-row-actions provider-connection-actions">
              <span class="sk-pill" data-sk-status></span>
              <span class="sk-btn" data-sk-verify></span>
              <span class="sk-btn" data-sk-provider-reconnect></span>
              <span class="sk-btn sk-btn--icon" data-sk-overflow></span>
            </div>
          </div>

          <!-- OpenCode is the second provider row and reports a configured-
               provider inventory under its head: the note, three inventory
               rows and the Connect provider row. -->
          <div v-if="n === 2" class="sk-inventory" data-sk-inventory>
            <p class="hint sk-inventory-note"><span class="sk-line sk-line--sub" style="width: 64%"></span></p>
            <div class="set-list">
              <div v-for="i in 3" :key="i" class="set-row" data-sk-inventory-row>
                <div class="set-row-head inventory-row-head">
                  <div class="set-row-main">
                    <div class="inventory-name">
                      <span class="sk-line" style="width: 30%"></span>
                      <span class="sk-pill sk-pill--tag"></span>
                    </div>
                    <p class="set-row-sub inventory-status"><span class="sk-line sk-line--sub" style="width: 38%"></span></p>
                  </div>
                  <span class="sk-btn" data-sk-reconnect></span>
                </div>
              </div>
            </div>
            <div class="inventory-connect" data-sk-connect>
              <span class="sk-btn" style="width: 173px"></span>
            </div>
          </div>

          <!-- Every provider reserves its defaults: two indented key/value rows
               (Default model, Session insights). -->
          <div class="provider-inline-defaults">
            <div
              v-for="i in 2"
              :key="i"
              class="set-subrow sk-default-row"
              data-sk-default
            >
              <span class="ws-label set-subrow-label"><span class="sk-line sk-line--label"></span></span>
              <span class="set-subrow-control"><span class="sk-input"></span></span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </SkeletonLoader>
</template>

<script setup lang="ts">
import SkeletonLoader from '../SkeletonLoader.vue'
</script>

<style scoped src="./settingsPanels.css"></style>

<style scoped>
.providers-skeleton .hint {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.provider-connections {
  display: flex;
  flex-direction: column;
}
.sk-provider-row {
  padding-block: var(--space-4);
  border-top: 0;
}
.provider-row-head {
  flex-wrap: wrap;
  justify-content: space-between;
  padding-block: 0;
}
.provider-row-head > .set-row-main { flex: 1 1 12rem; }
.provider-connection-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-inline-start: auto;
}
/* Loaded provider-action controls are text links with min-height --touch, and
   the overflow is the 44px provider-overflow button. */
.provider-connection-actions .sk-btn { height: var(--touch); }
.inventory-row-head .sk-btn { height: var(--touch); }
.provider-verify-note {
  max-width: 70ch;
  color: var(--fg3);
  margin: 0 0 var(--space-2);
}
.sk-btn--icon { width: var(--touch); height: var(--touch); }
.provider-connection-detail { display: block; margin-top: var(--space-1); }
.sk-inventory { padding-block: var(--space-2); }
.sk-inventory-note { margin-bottom: var(--space-3); }
.provider-inline-defaults { display: block; }
.inventory-row-head {
  flex-wrap: wrap;
  justify-content: space-between;
  padding-block: var(--space-3);
}
.inventory-row-head > .set-row-main { flex: 1 1 12rem; }
.inventory-name {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-1) var(--space-2);
}
.inventory-name > * { overflow-wrap: anywhere; white-space: normal; }
.inventory-status { margin-top: var(--space-1); }
.inventory-connect { margin-top: var(--space-3); }
.inventory-connect .sk-btn { width: 173px; height: var(--touch); }
.sk-default-row { gap: var(--space-3); }
.sk-default-row .set-subrow-control { max-width: 360px; }
</style>
