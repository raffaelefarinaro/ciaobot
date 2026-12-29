<script setup lang="ts">
import { t } from '../i18n'
import './chatDetails.css'
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'
import { writeClipboard } from '../lib/codeCopy'
import { branchLabel } from '../lib/repo'
import { chatLocationDiffers, repoChip } from '../lib/repoLocation'
import type { ProjectRepo, RepoLocation } from '../lib/types'
import AppIcon from './AppIcon.vue'
import RepoChangesDialog from './RepoChangesDialog.vue'

const props = defineProps<{
  repo: ProjectRepo
  location: Partial<RepoLocation> | null
  chatId: string
  eligible: boolean
}>()
const copied = ref(false)
const repoLabelId = useId()
let copyTimer: ReturnType<typeof setTimeout> | undefined
const chip = computed(() => repoChip(props.repo, props.location)!)
const differs = computed(() => chatLocationDiffers(props.repo, props.location))
// A checkout known to be clean has nothing to show; a worktree's state is unknown until read.
const canViewChanges = computed(() => props.eligible && chip.value.dirty !== false)
const changesOpen = ref(false)
watch(() => [props.chatId, props.repo.path, props.location?.path], () => { changesOpen.value = false })

async function copyPath() {
  if (!(await writeClipboard(chip.value.path))) return
  copied.value = true
  clearTimeout(copyTimer)
  copyTimer = setTimeout(() => { copied.value = false }, 1500)
}

function resetCopied() {
  clearTimeout(copyTimer)
  copied.value = false
}

watch(() => props.chatId, resetCopied)
onBeforeUnmount(() => { clearTimeout(copyTimer) })
</script>

<template>
  <section class="cd-section chat-repo-section" :aria-labelledby="repoLabelId">
    <div class="cd-head"><h3 :id="repoLabelId" class="cd-heading">{{ t('Repository') }}</h3></div>
    <div class="cd-rows">
      <div v-if="chip.missing" class="cd-row chat-repo-row chat-repo-missing-row">
        <AppIcon class="cd-icon" name="warning" />
        <span class="cd-main">
          <span class="cd-primary chat-repo-name">{{ chip.name }}</span>
          <span class="cd-detail cd-detail--wrap chat-repo-missing" role="status">{{ t('The linked folder is missing. Change or unlink it on the project page.') }}</span>
        </span>
      </div>
      <template v-else>
        <div class="cd-row chat-repo-row">
          <AppIcon class="cd-icon" name="folder" />
          <span class="cd-main">
            <span class="cd-primary chat-repo-name">{{ chip.name }}</span>
            <span class="cd-detail cd-mono chat-repo-path" :title="chip.path">{{ chip.path }}</span>
          </span>
          <span class="cd-trail">
            <button
              type="button"
              class="cd-action cd-action--icon chat-repo-copy"
              :aria-label="copied ? t('Path copied') : t('Copy path')"
              :title="chip.path"
              @click="copyPath"
            ><AppIcon :name="copied ? 'check' : 'copy'" /></button>
            <span class="sr-only" aria-live="polite">{{ copied ? t('Path copied') : '' }}</span>
          </span>
        </div>
        <div class="cd-row chat-repo-branch-row">
          <AppIcon class="cd-icon" name="branch" />
          <span class="cd-main">
            <span class="cd-primary cd-mono chat-repo-branch" :title="differs ? t('Main checkout is on {branch}').replace('{branch}', () => branchLabel(repo.branch)) : undefined"><span class="sr-only">{{ t('branch') }} </span>{{ chip.branch }}</span>
            <span class="cd-detail chat-repo-facts">
              <span v-if="chip.isWorktree" class="chat-repo-kind">worktree</span>
              <template v-if="chip.isWorktree && chip.dirty != null"> · </template>
              <button v-if="chip.dirty === true && canViewChanges" type="button" class="cd-action chat-repo-changes-button chat-repo-dirty" aria-haspopup="dialog" @click="changesOpen = true">
                <span class="chat-repo-dot" aria-hidden="true"></span>{{ t('uncommitted changes') }}
              </button>
              <span v-else-if="chip.dirty === true" class="chat-repo-dirty"><span class="chat-repo-dot" aria-hidden="true"></span>{{ t('uncommitted changes') }}</span>
              <span v-else-if="chip.dirty === false" class="chat-repo-clean">{{ t('clean') }}</span>
            </span>
          </span>
        </div>
        <div v-if="canViewChanges && chip.dirty == null" class="cd-row chat-repo-changes-control">
          <button type="button" class="cd-action chat-repo-changes-button" aria-haspopup="dialog" @click="changesOpen = true">{{ t('View changes') }}</button>
        </div>
        <RepoChangesDialog
          :open="changesOpen"
          :chat-id="chatId"
          :title="t('Changes · {name}').replace('{name}', () => chip.name)"
          :subtitle="`${chip.branch} · ${chip.path}`"
          @close="changesOpen = false"
        />
      </template>
    </div>
  </section>
</template>

<style scoped>
.chat-repo-kind { color: var(--fg3); }
.chat-repo-dirty { display: inline-flex; align-items: center; gap: 5px; }
.chat-repo-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--warning); flex: none; }
/* Warning colour wins over .cd-detail via the compound selector. */
.cd-detail.chat-repo-missing { color: var(--warning); }
.cd-row.chat-repo-changes-control { display: flex; align-items: center; min-width: 0; }
.chat-repo-changes-button { min-height: 44px; }
.chat-repo-changes-button.chat-repo-dirty {
  padding: 0;
  white-space: normal;
  text-align: left;
  text-decoration: underline;
  text-underline-offset: 3px;
}
</style>
