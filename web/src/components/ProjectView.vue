<template>
  <div v-if="project" class="project-view" data-rail-host>
    <!-- Like an open chat or automation: no brand or page tag, so on a phone
         close, title and actions share one row. -->
    <PaneHeader @open-sidebar="emit('open-sidebar')">
      <template #title>
        <div class="header-left">
          <!-- The same title row as an open chat: close, then the title rail of
               the workspace's projects (swipe or arrow keys to move along it,
               pull the title down to go back Home, double-click to rename), or
               the plain title when there is nothing to move to. -->
          <ItemTitleRow :rail="titleRailOn && !editingName" :close-label="t('Close project')" @close="$emit('close')">
            <div v-if="editingName" class="name-editor" @focusout="leaveName" @keydown.escape.stop.prevent="cancelEditName">
              <DictationField ref="nameField">
                <input
                  ref="nameInput"
                  class="title-input"
                  v-model="nameDraft"
                  :aria-label="t('Project name')"
                  @keyup.enter="saveName"
                  autofocus
                />
              </DictationField>
            </div>
            <!-- Keyed by project and by a refused switch, so a slide still
                 pending from the last project, or one the user cancelled, never
                 leaves the strip resting on a neighbour. -->
            <TitleRail
              v-else-if="titleRailOn"
              :key="`${project.project_id}:${railRemount}`"
              ref="titleRailRef"
              :items="titleRail.items.value"
              :current-id="project.project_id"
              :group-label="t('Projects in this workspace')"
              :busy="titleRail.switching.value"
              @select="onRailSelect"
              @rename="startEditName"
              @lean="railLean = $event"
              @pull="emit('pull', $event)"
              @pull-end="(dy: number, v: number) => emit('pull-end', dy, v)"
            />
            <!-- The project name is the title. Its workspace is named once, in
                 the sidebar's workspace scope, so it is not repeated here. -->
            <h2 v-else class="pane-title project-title" @dblclick="startEditName">{{ project.name }}<template v-if="inCodeMode(project.repo)"><CodeMark :repo="project.repo" class="project-title-code" /><span class="sr-only">, {{ projectCodeTitle(project.repo) }}</span></template></h2>
          </ItemTitleRow>
        </div>
      </template>
      <template #actions>
        <!-- A narrow project pane folds New chat and Complete into ⋯. -->
        <button type="button" class="btn-small btn-primary project-new-chat project-action-inline" aria-haspopup="dialog" @click="newChat">{{ t('New chat') }}</button>
        <button
          v-if="canComplete"
          class="btn-small project-action-inline"
          @click="doComplete"
        >{{ t('Complete') }}</button>
        <div
          ref="projectActionsEl"
          class="project-actions"
          :class="{ 'project-action-compact': project.is_auto }"
        >
          <button
            ref="projectActionsTrigger"
            type="button"
            class="btn-icon"
            :aria-label="t('Project actions')"
            aria-haspopup="menu"
            aria-controls="project-actions-menu"
            :aria-expanded="actionsOpen"
            @click="toggleProjectActions"
          >•••</button>
          <div
            v-if="actionsOpen"
            id="project-actions-menu"
            ref="projectActionsMenu"
            class="project-actions-menu"
            role="menu"
            :aria-label="t('Project actions')"
            @keydown="onProjectActionsKeydown"
          >
            <button type="button" role="menuitem" class="project-action-compact" aria-haspopup="dialog" @click="closeProjectActions(false); newChat()">{{ t('New chat') }}</button>
            <button v-if="canComplete" type="button" role="menuitem" class="project-action-compact" @click="closeProjectActions(false); doComplete()">{{ t('Complete') }}</button>
            <button v-if="!project.is_auto" type="button" role="menuitem" class="danger" @click="doDelete">{{ t('Delete project') }}</button>
          </div>
        </div>
      </template>
    </PaneHeader>

    <!-- Keyed by project: a step from the rail mounts the page fresh, so its
         arrival animation plays on every step, even two the same way. -->
    <div
      :key="project.project_id"
      class="page-grid page-grid--single project-grid"
      data-rail-lean
      :class="railMotionClass(railLean, railArrival)"
      :style="railLeanStyle(railLean)"
      @animationend="onArrivalEnd"
    >
      <div class="page-main" data-rail-column>
        <div class="project-heading">
          <div>
            <h1>{{ project.name }}</h1>
            <p v-if="project.context && tab !== 'details'">{{ project.context }}</p>
          </div>
          <button type="button" class="btn-primary project-action-compact" aria-haspopup="dialog" @click="newChat">{{ t('New chat') }}</button>
        </div>
        <div ref="tabList" class="project-tabs" role="tablist" :aria-label="t('Project')" @keydown="navigateTabs">
          <button
            v-for="item in tabs" :key="item.id"
            :id="`${uid}-${item.id}`" :data-tab="item.id"
            type="button" role="tab" :aria-selected="tab === item.id"
            :aria-controls="`${uid}-panel`" :tabindex="tab === item.id ? 0 : -1"
            @click="tab = item.id"
          >{{ item.label }}</button>
        </div>
        <div :id="`${uid}-panel`" role="tabpanel" :aria-labelledby="`${uid}-${tab}`">
          <!-- Keep the editor mounted so switching tabs preserves a context draft. -->
          <div v-show="tab === 'details'" class="project-details">
            <section class="project-section project-context" aria-labelledby="project-context-title">
              <div class="section-head">
                <h3 id="project-context-title">{{ t('Project context') }}</h3>
                <div class="section-actions">
                  <span v-if="contextStatus" class="status" :class="contextStatus">{{ contextStatusLabel }}</span>
                  <button
                    v-if="!editingContext"
                    type="button"
                    class="text-action"
                    @click="startEditContext"
                  >{{ t('Edit') }}</button>
                  <template v-else>
                    <button type="button" class="btn-small" :disabled="contextSaving" @click="cancelContextEdit">{{ t('Cancel') }}</button>
                    <button
                      type="button"
                      class="btn-small btn-primary"
                      :disabled="!contextDirty || contextSaving || recordingContext"
                      @click="saveContext"
                    >{{ contextSaving ? t('Saving…') : t('Save') }}</button>
                  </template>
                </div>
              </div>
              <label v-if="editingContext" class="sr-only" :for="`${uid}-project-context`">{{ t('Project context') }}</label>
              <DictationField v-if="editingContext" @recording="recordingContext = $event">
                <textarea
                  :id="`${uid}-project-context`"
                  v-model="contextDraft"
                  class="context-textarea"
                  :placeholder="t('Describe the outcome, constraints, and useful sources for this project.')"
                  rows="6"
                ></textarea>
              </DictationField>
              <p v-else class="context-display" :class="{ 'context-display--empty': !project.context }">
                {{ project.context || t('No project context yet. Add the outcome, constraints, and sources Ciao should keep in mind.') }}
              </p>
              <!-- Saving writes this into the canonical doc's `description:`
                   frontmatter, and a doc edit flows back here. Say so, or the write
                   into a vault file is invisible from the button that causes it. -->
              <p class="context-hint">
                {{ t('Sent with every message in this project.') }}
                <template v-if="project.vault_doc_path">
                  {{ t('Saved to') }} <button type="button" class="link-btn" @click="openContextDoc">{{ project.vault_doc_path }}</button>
                </template>
                <template v-else-if="project.vault_folder_only">
                  {{ t('Folder linked; add a note there to create a canonical project document.') }}
                </template>
              </p>
            </section>

            <section class="project-section project-resources">
              <div class="section-head"><h3>{{ t('Resources') }}</h3></div>
              <p v-if="project.vault_folder" class="rail-path"><code>{{ project.vault_folder }}</code></p>
              <p v-else class="rail-note">{{ t('No vault folder: this project\'s chats and context live in Ciaobot.') }}</p>
              <p v-if="project.vault_folder_only && !project.vault_doc_path" class="rail-note">
                {{ t('Folder linked; no project note has been found yet.') }}
              </p>
              <div class="resources">
                <button v-if="project.vault_doc_path" type="button" @click="openContextDoc"><AppIcon name="doc" :size="19" />{{ t('Project note') }}</button>
                <button v-if="project.vault_folder" type="button" class="rail-browse" @click="browseProjectFolder">
                  <AppIcon name="folder" :size="19" />{{ t('Browse files') }}
                </button>
                <RouterLink class="rail-artifacts" :to="{ path: '/artifacts', query: { project_id: project.project_id } }">
                  <AppIcon name="grid" :size="19" />{{ t('Project artifacts') }}
                </RouterLink>
              </div>
              <p v-if="browseError" class="rail-note rail-browse-error" role="alert">{{ browseError }}</p>
            </section>

            <section v-if="showRepoSection" class="project-section project-repo" aria-labelledby="project-repo-title">
              <div class="section-head">
                <h3 id="project-repo-title">{{ t('Repository') }}</h3>
                <div class="section-actions">
                  <template v-if="project.repo">
                    <button type="button" class="text-action" aria-haspopup="dialog" :disabled="repoBusy" @click="openRepoPicker">{{ t('Change') }}</button>
                    <button type="button" class="text-action" aria-haspopup="dialog" :disabled="repoBusy" @click="unlinkRepo">{{ t('Unlink') }}</button>
                  </template>
                  <button v-else type="button" class="text-action" aria-haspopup="dialog" @click="openRepoPicker">{{ t('Link') }}</button>
                </div>
              </div>
              <template v-if="project.repo">
                <p class="repo-path"><code>{{ project.repo.path }}</code></p>
                <p v-if="project.repo.missing" class="repo-missing" role="status">
                  {{ t('This folder is missing or is no longer a git repository. Change or unlink it.') }}
                </p>
                <p v-else class="repo-meta">
                  <span class="repo-branch"><span aria-hidden="true">⑂</span> {{ branchLabel(project.repo.branch) }}</span>
                  <span v-if="project.repo.dirty" class="repo-dirty"><span class="repo-dirty-dot" aria-hidden="true"></span>{{ t('uncommitted changes') }}</span>
                  <span v-else class="repo-clean">{{ t('clean') }}</span>
                  <button
                    type="button"
                    class="text-action"
                    :title="t('Opens AGENTS.md, or CLAUDE.md when the repository has no AGENTS.md')"
                    :disabled="repoBusy"
                    @click="openRepoInstructions"
                  >{{ t('Open AGENTS.md') }}</button>
                </p>
              </template>
              <p v-else class="empty-row">{{ t('No repository linked. Link one to give this project\'s chats the repository\'s agent instructions and skills.') }}</p>
              <p v-if="repoError" class="repo-error" role="alert">{{ repoError }}</p>
              <RepoPickerDialog
                :open="repoPickerOpen"
                :project-id="project.project_id"
                :project-name="project.name"
                :current-path="project.repo?.path ?? null"
                :suggested-path="repoSuggestion || undefined"
                @close="closeRepoPicker"
              />
            </section>

            <!-- The terminal is not a repository feature. A project without a
                 repository still needs a shell — a provider sign-in, an install,
                 an MCP server that stopped answering — so the terminal has a
                 section of its own, outside the repository's, and every project
                 has one. -->
            <section class="project-section project-terminal" aria-labelledby="project-terminal-title">
              <div class="section-head">
                <h3 id="project-terminal-title">{{ t('Terminal') }}</h3>
              </div>
              <p class="section-hint">
                {{ t('A shell on the engine\'s own machine, in the linked repository or the workspace folder. Nothing runs until you start a session.') }}
              </p>
              <BrowserTerminalButton :project-id="project.project_id" />
            </section>

            <section class="project-section">
              <div class="section-head"><h3>{{ t('Manage') }}</h3></div>
              <div class="resources">
                <button type="button" @click="startEditName">{{ t('Rename project') }}</button>
                <button v-if="canComplete" type="button" @click="doComplete">{{ t('Complete project') }}</button>
              </div>
            </section>
          </div>

          <template v-if="tab === 'overview' || tab === 'chats'">
            <section v-for="group in chatGroups" :key="group.id" class="project-section" :aria-labelledby="`${uid}-${group.id}-title`">
              <div class="section-head">
                <h3 :id="`${uid}-${group.id}-title`">{{ group.title }}<span v-if="group.id === 'needs'" class="attention-count">{{ group.chats.length }}</span></h3>
                <button v-if="group.id === 'recent'" type="button" class="text-action" @click="selectTab('chats')">{{ t('View all') }}</button>
              </div>
              <input v-if="tab === 'chats'" v-model="search" type="search" class="project-search"
                :aria-label="t('Search chats and archive')" :placeholder="t('Search chats and archive')" />
              <div v-if="group.chats.length" class="chat-list" :class="{ attention: group.id === 'needs' }">
                <button
                  v-for="chat in group.chats"
                  :key="chat.chat_id"
                  type="button"
                  class="chat-row"
                  @click="openChat(chat.chat_id)"
                  :title="chat.title"
                >
                  <AppIcon name="comment" :size="19" />
                  <span class="chat-row-main">
                    <span class="chat-row-heading">
                      <!-- Chat-level unread is title weight, not a digit: chatUnread() is
                           binary, so a badge could only ever read "1". -->
                      <span
                        class="chat-name"
                        :class="{ 'chat-name--unread': store.chatUnread(chat.chat_id) > 0 }"
                      >{{ chat.title }}</span>
                      <ChatSignals :chat-id="chat.chat_id" density="row" :hue="workspaceHue" />
                    </span>
                    <!-- Same status grammar as Home's rows, read from the same
                         signals, so a chat never reads differently in two places. -->
                    <span class="chat-row-sub" :class="{ 'sr-only': !store.chatNeedsYou(chat.chat_id) && !store.chatReplyPending(chat.chat_id) && !store.chatUnread(chat.chat_id) && !store.chatRunningShells(chat.chat_id) }">{{ chatStatusPhrase(chat) }}</span>
                  </span>
                  <span class="chat-row-time">{{ formatRelative(chatActivity(chat)) }}</span>
                  <AppIcon name="chevron" class="row-chevron" />
                </button>
              </div>
              <p v-else-if="tab === 'chats' && query" class="empty-row">{{ t('No matching active chats.') }}</p>
              <p v-else class="empty-row">{{ t('No active chats in this project.') }} <button type="button" class="link-btn" @click="newChat">{{ t('Start one') }}</button></p>
            </section>
          </template>

          <section v-if="tab === 'overview' && (project.vault_doc_path || project.vault_folder || showRepoSection)" class="project-section project-shortcuts">
            <div class="section-head"><h3>{{ t('Project resources') }}</h3></div>
            <div class="resources">
              <button v-if="project.vault_doc_path" type="button" @click="openContextDoc"><AppIcon name="doc" :size="19" />{{ t('Project note') }}</button>
              <button v-if="project.vault_folder" type="button" class="browse-files" @click="browseProjectFolder"><AppIcon name="folder" :size="19" />{{ t('Files') }}</button>
              <button v-if="showRepoSection" type="button" @click="selectTab('details')"><AppIcon name="code" :size="19" />{{ t('Repository') }}</button>
            </div>
            <p v-if="browseError" class="rail-browse-error" role="alert">{{ browseError }}</p>
          </section>

          <section v-if="tab === 'overview' || tab === 'automations'" class="project-section project-automations" aria-labelledby="project-automations-title">
            <div class="section-head">
              <h3 id="project-automations-title">{{ tab === 'overview' ? t('Upcoming automations') : t('Automations for {name}').split('{name}').join(project.name) }}</h3>
              <button v-if="tab === 'overview'" type="button" class="text-action" @click="selectTab('automations')">{{ t('View all') }}</button>
              <button v-else-if="!creatingAutomation && project.kind !== 'memory'" type="button" class="text-action" @click="creatingAutomation = true">{{ t('New automation') }}</button>
            </div>
            <template v-if="tab !== 'automations' || !creatingAutomation">
              <div v-if="projectSchedules.length" class="automation-list">
                <button
                  v-for="schedule in visibleSchedules"
                  :key="schedule.schedule_id"
                  type="button"
                  class="automation-row"
                  @click="openAutomation(schedule.schedule_id)"
                >
                  <AppIcon name="clock" :size="19" />
                  <span class="automation-row-main">
                    <span class="automation-title" :class="{ 'automation-title--paused': !schedule.enabled }">{{ schedule.title || promptTitle(schedule.prompt) }}</span>
                    <span class="automation-row-meta">
                      <span>{{ scheduleFrequencyLabel(schedule) }}</span>
                      <span class="dot">·</span>
                      <span>{{ scheduleTargetLabel(schedule) }}</span>
                    </span>
                  </span>
                  <span class="automation-next">{{ schedule.enabled ? t('next {time}').replace('{time}', automationTimestamp(schedule.next_run)) : t('Paused') }}</span>
                  <AppIcon name="chevron" class="row-chevron" />
                </button>
                <p v-if="!visibleSchedules.length" class="empty-row">{{ t('No upcoming automations.') }}</p>
                <div v-if="taskStore.scheduleLoadError" class="automation-stale" role="status">
                  {{ t('Could not refresh automations. Showing the last successful load.') }}
                  <button type="button" class="btn-small" @click="loadAutomations">{{ t('Retry') }}</button>
                </div>
              </div>
              <SkeletonLoader v-else-if="schedulesState === 'loading'" :label="t('Loading automations')" variant="custom">
                <div class="automation-list" data-sk-automation-list>
                  <div
                    v-for="n in 2"
                    :key="n"
                    class="automation-row automation-row--skeleton"
                    data-sk-automation-row
                  >
                    <span class="automation-row-main">
                      <span class="automation-title"><span class="sk-line" style="width: 46%"></span></span>
                      <span class="automation-row-meta"><span class="sk-line sk-line--sub" style="width: 58%"></span></span>
                    </span>
                    <span class="automation-next"><span class="sk-line sk-line--sub" style="width: 64px"></span></span>
                  </div>
                </div>
              </SkeletonLoader>
              <p v-else-if="schedulesState === 'error'" class="empty-row" role="alert">
                {{ t('Could not load automations.') }}
                <button type="button" class="btn-small" @click="loadAutomations">{{ t('Retry') }}</button>
              </p>
              <p v-else class="empty-row">{{ t('No automations deliver prompts to this project.') }}</p>
            </template>
          </section>
          <div v-if="creatingAutomation" v-show="tab === 'automations'" class="page-grid page-grid--single project-create">
            <NewScheduleForm ref="automationForm" :initial-project-id="project.project_id" @created="creatingAutomation = false" @cancel="creatingAutomation = false" />
          </div>

          <section v-if="tab === 'chats'" class="project-section" aria-labelledby="project-archived-title">
            <div class="section-head">
              <h3 id="project-archived-title">{{ t('Archived') }}<span v-if="archiveData && !archiveLoading && !archiveError" class="section-count">{{ archiveTotal }}</span></h3>
            </div>
            <div :aria-busy="archiveLoading">
              <SkeletonLoader v-if="archiveLoading" :label="t('Loading archived chats')" variant="custom">
                <div class="chat-list" data-sk-archive-list>
                  <div v-for="n in 3" :key="n" class="chat-row archived" data-sk-archive-row>
                    <span class="chat-row-main"><span class="sk-line" style="width: 44%"></span></span>
                    <span class="chat-row-time"><span class="sk-line sk-line--sub" style="width: 62px"></span></span>
                  </div>
                </div>
              </SkeletonLoader>
              <p v-else-if="archiveError" class="empty-row" role="alert">
                {{ archiveError }}
                <button type="button" class="btn-small" @click="loadArchives">{{ t('Retry') }}</button>
              </p>
              <template v-else-if="archiveData">
                <div v-if="archiveRows.length" class="chat-list">
                  <button
                    v-for="chat in archiveRows"
                    :key="chat.chat_id"
                    type="button"
                    class="chat-row archived"
                    :class="{ clickable: chat.archive_path }"
                    :disabled="!chat.archive_path"
                    @click="openArchive(chat)"
                  >
                    <AppIcon name="file" :size="19" />
                    <span class="chat-row-main"><span class="chat-name">{{ chat.title }}</span></span>
                    <span class="chat-row-time">{{ formatDate(chat.created_at) }}</span>
                    <AppIcon name="chevron" class="row-chevron" />
                  </button>
                </div>
                <p v-else class="empty-row">{{ query ? t('No matching archived chats.') : t('No archived chats.') }}</p>
              </template>
              <div v-if="!archiveError && archiveTotal > ARCHIVED_PER_PAGE" class="pagination">
                <button type="button" class="btn-small" :aria-disabled="archiveLoading || archivedPage === 0" @click="!archiveLoading && archivedPage > 0 && archivedPage--">{{ t('Previous') }}</button>
                <span class="page-info" aria-live="polite">{{ archivedPage + 1 }} / {{ totalArchivedPages }}</span>
                <button type="button" class="btn-small" :aria-disabled="archiveLoading || archivedPage >= totalArchivedPages - 1" @click="!archiveLoading && archivedPage < totalArchivedPages - 1 && archivedPage++">{{ t('Next') }}</button>
              </div>
            </div>
          </section>
          <aside v-show="tab === 'details'" class="project-rail" :aria-label="t('Project summary')">
            <section class="rail-section">
              <h3 class="rail-title">{{ t('Now') }}</h3>
              <div class="rail-kvs">
                <div class="rail-kv"><span>{{ t('Need you') }}</span><strong :class="{ 'rail-attention': needsInputCount > 0 }">{{ needsInputCount }}</strong></div>
                <div class="rail-kv"><span>{{ t('Working') }}</span><strong>{{ workingCount }}</strong></div>
                <div class="rail-kv"><span>{{ t('Unread') }}</span><strong>{{ totalUnread }}</strong></div>
                <div class="rail-kv"><span>{{ t('Active chats') }}</span><strong>{{ activeChats.length }}</strong></div>
                <div v-if="archiveData" class="rail-kv"><span>{{ t('Archived') }}</span><strong>{{ archiveData.total }}</strong></div>
                <div v-if="project.created_at" class="rail-kv"><span>{{ t('Created') }}</span><strong>{{ formatDate(project.created_at) }}</strong></div>
              </div>
            </section>
          </aside>
        </div>
      </div>
    </div>

    <div v-if="closureOpen" class="modal-backdrop" @click.self="closeClosure">
      <div
        ref="closureEl"
        class="modal-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-closure-title"
      >
        <header class="closure-head">
          <h3 id="project-closure-title">{{ t('Close {name}').split('{name}').join(project.name) }}</h3>
          <button type="button" class="btn-icon" :aria-label="t('Close')" :disabled="closureBusy" @click="closeClosure">×</button>
        </header>
        <form class="closure-form" novalidate @submit.prevent="submitClosure()">
          <fieldset class="closure-outcome">
            <legend>{{ t('How did it end?') }}</legend>
            <label><input v-model="closureOutcome" type="radio" value="completed" :disabled="closureBusy" /> {{ t('Completed') }}</label>
            <label><input v-model="closureOutcome" type="radio" value="stopped" :disabled="closureBusy" /> {{ t('Stopped') }}</label>
          </fieldset>
          <div class="form-group">
            <label for="project-closure-note">{{ t('Note (optional)') }}</label>
            <p id="project-closure-help" class="hint">{{ t('How it finished, or why it stopped. Chats will be archived. Open tasks stay on the board.') }}</p>
            <DictationField @recording="recordingClosure = $event">
              <textarea
                id="project-closure-note"
                ref="closureNoteField"
                v-model="closureNote"
                rows="5"
                aria-describedby="project-closure-help"
                :disabled="closureBusy"
              ></textarea>
            </DictationField>
          </div>
          <p class="hint">
            {{ activeChats.length === 1 ? t('1 chat will be archived.') : t('{n} chats will be archived.').replace('{n}', String(activeChats.length)) }}
            <template v-if="openTaskCount !== null"> {{ openTaskCount === 1 ? t('1 open task stays on the board.') : t('{n} open tasks stay on the board.').replace('{n}', String(openTaskCount)) }}</template>
          </p>
          <p v-if="closureError" class="closure-error" role="alert">{{ closureError }}</p>
          <div class="form-actions">
            <button type="submit" class="btn-primary" :disabled="closureBusy || recordingClosure">{{ closureBusy ? t('Closing…') : (closureOutcome === 'stopped' ? t('Stop project') : t('Complete project')) }}</button>
            <button type="button" class="btn-small" :disabled="closureBusy" @click="closeClosure">{{ t('Cancel') }}</button>
          </div>
        </form>
      </div>
    </div>
  </div>
  <div v-else-if="!store.bootstrapped" class="project-view">
    <PaneHeader @open-sidebar="emit('open-sidebar')">
      <template #title><span class="sk-line sk-line--title" aria-hidden="true"></span></template>
    </PaneHeader>
    <SkeletonLoader :label="t('Loading your workspaces')" variant="custom">
      <div class="page-grid page-grid--single project-grid">
        <div class="page-main">
          <div class="project-heading"><span class="sk-line sk-line--title"></span></div>
          <div class="project-tabs">
            <span v-for="item in tabs" :key="item.id" class="sk-line sk-line--label"></span>
          </div>
          <div class="project-section">
            <div class="section-head"><span class="sk-line sk-line--label"></span></div>
            <div v-for="width in ['60%', '44%', '52%']" :key="width" class="chat-row">
              <span class="sk-dot"></span>
              <span class="chat-row-main"><span class="sk-line" :style="{ width }"></span></span>
              <span class="sk-line sk-line--label"></span>
            </div>
          </div>
        </div>
      </div>
    </SkeletonLoader>
  </div>
  <div v-else class="empty-state">{{ t('Project not found.') }}</div>
</template>

<script setup lang="ts">
import { formatLocale, t } from '../i18n'
import DictationField from './DictationField.vue'
import SkeletonLoader from './SkeletonLoader.vue'
import { ref, computed, watch, onBeforeUnmount, onMounted, nextTick, useId } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRouter, type RouteLocationNormalized } from 'vue-router'
import { useProjectStore } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import { useFileViewerStore } from '../stores/fileViewer'
import { askConfirm } from '../lib/confirm'
import { projectDeleteMessage, projectDeleteToastBody } from '../lib/projectDelete'
import { errorMessage } from '../lib/errorMessage'
import { api } from '../lib/api'
import { useModalFocus } from '../composables/useModalFocus'
import { formatRelative } from '../lib/relativeTime'
import { chatActivityTimestamp } from '../lib/homeLanes'
import { runningShellsLabel } from '../lib/runningShellsLabel'
import { colorForWorkspace } from '../lib/workspaceColors'
import PaneHeader from './PaneHeader.vue'
import NewScheduleForm from './NewScheduleForm.vue'
import TitleRail from './TitleRail.vue'
import ItemTitleRow from './ItemTitleRow.vue'
import { railLeanStyle, railMotionClass } from '../lib/titleRail'
import { takeProjectRailArrival, useProjectRail } from '../composables/useProjectRail'
import BrowserTerminalButton from './BrowserTerminalButton.vue'
import RepoPickerDialog from './RepoPickerDialog.vue'
import { branchLabel, findRepoInstructions, inCodeMode, projectCodeTitle } from '../lib/repo'
import CodeMark from './CodeMark.vue'
import ChatSignals from './ChatSignals.vue'
import AppIcon from './AppIcon.vue'
import type { ChatInfo, ChatArchivePage, Schedule } from '../lib/types'

const props = defineProps<{ projectId: string }>()
const emit = defineEmits<{
  close: []
  'open-sidebar': []
  // A downward drag on the title rail, and its release: ChatLayout's pull-to-close.
  pull: [dy: number]
  'pull-end': [dy: number, velocity: number]
}>()

const store = useProjectStore()
const taskStore = useTaskStore()
const router = useRouter()

const project = computed(() => store.projects.find(p => p.project_id === props.projectId) || null)

// Unique per mounted instance, so the context editor's label/textarea pair
// stays valid even if two project views are ever alive at once.
const uid = useId()

const tabs = computed(() => [
  { id: 'overview', label: t('Overview') },
  { id: 'chats', label: t('Chats') },
  { id: 'automations', label: t('Project automations') },
  { id: 'details', label: t('Details') },
] as const)
type ProjectTab = typeof tabs.value[number]['id']
const tab = ref<ProjectTab>('overview')
const tabList = ref<HTMLElement>()
const creatingAutomation = ref(false)
const automationForm = ref<InstanceType<typeof NewScheduleForm> | null>(null)
const search = ref('')
const query = computed(() => search.value.trim().toLocaleLowerCase())

function selectTab(id: ProjectTab) {
  tab.value = id
  tabList.value?.querySelector<HTMLButtonElement>(`[data-tab="${id}"]`)?.focus()
}

function navigateTabs(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const items = tabs.value
  const index = items.findIndex(item => item.id === tab.value)
  let next: number
  if (event.key === 'ArrowRight') next = (index + 1) % items.length
  else if (event.key === 'ArrowLeft') next = (index + items.length - 1) % items.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = items.length - 1
  else return
  event.preventDefault()
  selectTab(items[next].id)
}

watch(() => props.projectId, () => {
  tab.value = 'overview'
  search.value = ''
  discardEditors()
  contextStatus.value = ''
  closeProjectActions(false)
})

watch(project, (p) => {
  if (p && p.workspace && p.workspace !== store.activeWorkspace) {
    store.activeWorkspace = p.workspace
  }
}, { immediate: true })

const allChats = computed(() => store.chats.filter(c => c.project_id === props.projectId))
const projectChatIds = computed(() => new Set(allChats.value.map(chat => chat.chat_id)))
const projectSchedules = computed(() =>
  taskStore.schedules.filter(schedule =>
    schedule.web_project_id === props.projectId
      || (schedule.web_chat_id !== null && projectChatIds.value.has(schedule.web_chat_id)),
  ),
)

function automationState(count: number): 'list' | 'loading' | 'error' | 'none' {
  if (count > 0) return 'list'
  if (taskStore.scheduleLoadError) return 'error'
  if (taskStore.scheduleLoading || !taskStore.schedulesLoaded) return 'loading'
  return 'none'
}
const schedulesState = computed(() => automationState(projectSchedules.value.length))

const visibleSchedules = computed(() => tab.value === 'automations'
  ? projectSchedules.value
  : projectSchedules.value.filter(s => s.enabled && s.next_run && s.frequency !== 'manual')
    .sort((a, b) => Date.parse(a.next_run!) - Date.parse(b.next_run!)).slice(0, 3))

async function loadAutomations(): Promise<void> {
  try {
    await taskStore.fetchSchedules()
  } catch {
    // The shared task store retains the error and the last successful snapshot.
  }
}
const activeChats = computed(() => store.projectChats(props.projectId))

const chatGroups = computed(() => {
  if (tab.value === 'chats') {
    const chats = activeChats.value.filter(chat => !query.value ||
      chat.title.toLocaleLowerCase().includes(query.value) || chatStatusPhrase(chat).toLocaleLowerCase().includes(query.value))
    return [{ id: 'all', title: t('Chats'), chats }]
  }
  const needs: ChatInfo[] = []
  const recent: ChatInfo[] = []
  for (const chat of activeChats.value) {
    if (store.chatNeedsYou(chat.chat_id)) needs.push(chat)
    else if (recent.length < 4) recent.push(chat)
  }
  return [
    { id: 'needs', title: t('Needs you'), chats: needs },
    { id: 'recent', title: t('Recent chats'), chats: recent },
  ].filter(group => group.chats.length || !activeChats.value.length && group.id === 'recent')
})

const totalUnread = computed(() => store.projectUnread(props.projectId))
const needsInputCount = computed(() => store.projectNeedsInput(props.projectId))
const workingCount = computed(() =>
  activeChats.value.filter(c => store.chatReplyPending(c.chat_id)).length,
)

// Hue follows the project's workspace so the marks here read the same as the
// sidebar and the home lanes rather than inheriting the active accent.
const workspaceHue = computed(() =>
  colorForWorkspace(store.workspaceOptions.find(w => w.name === project.value?.workspace)),
)

function chatActivity(chat: ChatInfo): string {
  return chatActivityTimestamp(chat)
}

// Home's tier order: a question or permission beats work in flight, which
// beats an unread reply.
function chatStatusPhrase(chat: ChatInfo): string {
  if (store.chatNeedsYou(chat.chat_id)) return store.chatPendingQuestion(chat.chat_id) || t('waiting for you')
  if (store.chatIsWorking(chat.chat_id)) return t('agent is working')
  const agents = store.chatRunningAgents(chat.chat_id)
  if (agents) return agents === 1 ? t('1 subagent running') : t('{n} subagents running').replace('{n}', String(agents))
  if (store.chatReplyPending(chat.chat_id)) return t('Reply pending')
  // After unread, as on Home: a fresh reply files a chat under Unread there too.
  if (store.chatUnread(chat.chat_id) > 0) return t('new reply')
  const shells = store.chatRunningShells(chat.chat_id)
  if (shells > 0) return runningShellsLabel(shells)
  return t('no new activity')
}

function promptTitle(prompt: string): string {
  const first = prompt.split('\n')[0].trim()
  return first.length > 60 ? first.slice(0, 57) + '...' : first
}

function scheduleTargetLabel(schedule: Schedule): string {
  if (schedule.web_project_id === props.projectId) return t('new chat per run')
  if (schedule.web_chat_id) {
    return allChats.value.find(chat => chat.chat_id === schedule.web_chat_id)?.title
      || schedule.context_label
      || t('Unavailable chat')
  }
  return schedule.context_label || t('General')
}

function scheduleFrequencyLabel(schedule: Schedule): string {
  if (schedule.frequency === 'interval') return t('every {n} min').replace('{n}', String(schedule.interval_minutes))
  if (schedule.frequency === 'once') return t('once · {date}').replace('{date}', schedule.run_at_date || t('date pending'))
  if (schedule.frequency === 'manual') return t('manual')
  if (schedule.frequency === 'monthly') return t('monthly · day {n}').replace('{n}', String(schedule.day_of_month || '—'))
  if (schedule.frequency === 'weekly') {
    return schedule.days_of_week?.length ? `${t('weekly')} · ${schedule.days_of_week.join(', ')}` : t('weekly')
  }
  return t('daily')
}

// Past timestamps go through the shared helper — this file already had a
// private formatRelative removed once for forking the dialect (DESIGN_SYSTEM
// §6).
// formatRelative is past-only (it clamps negative elapsed time to zero), so a
// future next_run would read as "just now" and gets an absolute date instead.
function automationTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'never'
  const timestamp = Date.parse(iso)
  if (!Number.isFinite(timestamp)) return iso
  if (timestamp > Date.now()) {
    return new Date(timestamp).toLocaleString(formatLocale.value, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    })
  }
  return formatRelative(iso, { suffix: true, absoluteAfterDays: 7 })
}

function openAutomation(id: string): void {
  router.push(`/schedules/${id}`)
}

const ARCHIVED_PER_PAGE = 10
const archiveOpen = computed(() => tab.value === 'chats')
const searchingArchive = computed(() => Boolean(query.value))
const archivedPage = ref(0)
const archiveData = ref<ChatArchivePage | null>(null)
const archiveLoading = ref(false)
const archiveError = ref('')
let archiveRequest = 0
const archiveMatches = computed(() => (archiveData.value?.items ?? []).filter(chat =>
  chat.title.toLocaleLowerCase().includes(query.value)))
const archiveTotal = computed(() => query.value ? archiveMatches.value.length : archiveData.value?.total ?? 0)
const archiveRows = computed(() => query.value
  ? archiveMatches.value.slice(archivedPage.value * ARCHIVED_PER_PAGE, (archivedPage.value + 1) * ARCHIVED_PER_PAGE)
  : archiveData.value?.items ?? [])
const totalArchivedPages = computed(() => Math.ceil(archiveTotal.value / ARCHIVED_PER_PAGE) || 1)

async function loadArchives(): Promise<void> {
  const request = ++archiveRequest
  const projectId = props.projectId
  archiveLoading.value = true
  archiveError.value = ''
  try {
    // The archive API has no title filter. Only an actual search reads past
    // the requested page, in batches up to the endpoint's 100-item limit.
    const full = searchingArchive.value
    const limit = full ? 100 : ARCHIVED_PER_PAGE
    const offset = full ? 0 : archivedPage.value * limit
    const items: ChatArchivePage['items'] = []
    let total: number
    do {
      const data = await api.get<ChatArchivePage>(
        `/api/projects/${encodeURIComponent(projectId)}/chats?archived=1&limit=${limit}&offset=${offset + items.length}`,
      )
      if (request !== archiveRequest || projectId !== props.projectId) return
      if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.total) || data.total < 0) throw new Error('malformed archive page')
      total = data.total
      if (full && !data.items.length && items.length < total) throw new Error('incomplete archive page')
      items.push(...data.items)
    } while (full && items.length < total)
    archiveData.value = { items, total, offset, limit }
    archivedPage.value = Math.min(archivedPage.value, totalArchivedPages.value - 1)
  } catch {
    if (request === archiveRequest) archiveError.value = t('Could not load archived chats.')
  } finally {
    if (request === archiveRequest) archiveLoading.value = false
  }
}
watch(query, () => { archivedPage.value = 0 })
watch([archiveOpen, searchingArchive, () => searchingArchive.value ? 0 : archivedPage.value], ([open]) => {
  if (open) void loadArchives()
  else {
    archiveRequest++
    archiveLoading.value = false
  }
})
watch(() => props.projectId, () => {
  archiveRequest++
  archivedPage.value = 0
  archiveData.value = null
  archiveError.value = ''
  archiveLoading.value = false
})
// Archive/delete events update the catalog; refresh only an archive already
// being viewed, never fetch hidden pages during ordinary chat activity.
watch(() => allChats.value.filter(chat => chat.archived).map(chat => chat.chat_id).join(','), () => {
  if (archiveOpen.value) void loadArchives()
})
onBeforeUnmount(() => { archiveRequest++ })

const canComplete = computed(() => !!project.value?.vault_folder && !project.value?.is_auto)

// ── Title rail ─────────────────────────────────────────────────────────
// The workspace's projects in the sidebar's order. The view stays mounted
// across projects, so an arrival from the rail is read on each change of
// project rather than at setup.
const titleRail = useProjectRail(() => props.projectId)
const titleRailOn = computed(() => titleRail.items.value.length > 1)
const titleRailRef = ref<InstanceType<typeof TitleRail> | null>(null)
const railLean = ref(0)
const railArrival = ref<-1 | 1 | 0>(0)
// Bumped when a switch is refused, so the rail remounts centred on this project.
const railRemount = ref(0)
// Only the page's own arrival ends it, not an animation bubbling up from inside it.
function onArrivalEnd(e: AnimationEvent): void {
  if (e.target === e.currentTarget) railArrival.value = 0
}
watch(() => props.projectId, () => {
  railLean.value = 0
  railArrival.value = takeProjectRailArrival()
})

/** An edit that moving to another project would throw away. */
function holdsDraft(): boolean {
  const nameDirty = editingName.value && !!project.value && nameDraft.value.trim() !== project.value.name
  return nameDirty || (editingContext.value && contextDirty.value) || (creatingAutomation.value && !!automationForm.value?.dirty)
}

/**
 * Workspace switches change the form's available targets before routing Home.
 * Ask before that mutation, and share one decision across all open editors.
 */
async function confirmLeave(): Promise<boolean> {
  if (!automationForm.value?.submitting) {
    if (!holdsDraft()) return true
    if (await askConfirm(t('Discard your unsaved changes to this project?'), {
      title: t('Unsaved changes'),
      confirmLabel: t('Discard changes'),
      destructive: true,
    })) return true
  }
  railLean.value = 0
  railRemount.value++
  return false
}
function discardEditors() {
  editingName.value = false
  editingContext.value = false
  creatingAutomation.value = false
}
async function guardRoute(to: RouteLocationNormalized): Promise<boolean> {
  if (to.params.projectId === props.projectId) return true
  if (!await confirmLeave()) return false
  discardEditors()
  return true
}
onBeforeRouteLeave(guardRoute)
onBeforeRouteUpdate(guardRoute)
onBeforeUnmount(store.registerWorkspaceSwitchGuard(confirmLeave))
// A later guard can still veto the switch. Only clear editors once it happens.
watch(() => store.activeWorkspace, workspace => {
  if (project.value && project.value.workspace !== workspace) discardEditors()
}, { flush: 'sync' })

// A swipe or a click on a neighbour: the route guard asks about a draft, and a
// refused or failed switch remounts the rail centred on this project.
async function onRailSelect(id: string): Promise<void> {
  await titleRail.select(id).catch(() => {
    railLean.value = 0
    railRemount.value++
  })
}

// Previous / next project (the previous / next chat chord): the rail slides the
// neighbour in before switching, like a swipe. Never step over an open editor.
function selectAdjacent(direction: -1 | 1): boolean {
  if (!titleRailOn.value || editingName.value || editingContext.value || creatingAutomation.value) return false
  // A sheet or menu of this page is open: its action belongs to this project.
  if (actionsOpen.value || closureOpen.value || repoPickerOpen.value) return false
  return titleRailRef.value ? titleRailRef.value.slide(direction) : titleRail.step(direction)
}

defineExpose({ selectAdjacent, canComplete, doComplete })

// ── Name edit ──────────────────────────────────────────────────────────
const editingName = ref(false)
const nameInput = ref<HTMLInputElement>()
const nameField = ref<InstanceType<typeof DictationField>>()
let savingName: typeof nameField.value
const nameDraft = ref('')
function startEditName() {
  if (!project.value) return
  nameDraft.value = project.value.name
  editingName.value = true
  void nextTick(() => nameInput.value?.focus())
}
function cancelEditName() {
  if (project.value) nameDraft.value = project.value.name
  editingName.value = false
}
function leaveName(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).contains(event.relatedTarget)) return
  void saveName()
}
async function saveName() {
  const field = nameField.value
  const id = project.value?.project_id
  if (!field || !id || savingName === field || !editingName.value) return
  savingName = field
  try {
    if (!await field.finish() || field !== nameField.value || !editingName.value || project.value?.project_id !== id) return
    const name = nameDraft.value.trim()
    if (name && name !== project.value.name) await store.updateProject(id, { name })
    if (field === nameField.value && nameDraft.value.trim() === name) editingName.value = false
  } finally {
    if (savingName === field) savingName = undefined
  }
}

// ── Context edit ───────────────────────────────────────────────────────
const editingContext = ref(false)
const recordingContext = ref(false)
const recordingClosure = ref(false)
const actionsOpen = ref(false)
const projectActionsEl = ref<HTMLElement | null>(null)
const projectActionsTrigger = ref<HTMLButtonElement | null>(null)
const projectActionsMenu = ref<HTMLElement | null>(null)

function closeProjectActions(restoreFocus = false) {
  if (!actionsOpen.value) return
  actionsOpen.value = false
  if (restoreFocus) void nextTick(() => projectActionsTrigger.value?.focus())
}

/** The menu's items as drawn: the compact actions are in the DOM
 *  at every width, but hidden on a wider pane, and focus must skip them. */
function menuItems(): HTMLButtonElement[] {
  return Array.from(projectActionsMenu.value?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])
    .filter(item => getComputedStyle(item).display !== 'none')
}

function toggleProjectActions() {
  if (actionsOpen.value) {
    closeProjectActions(true)
    return
  }
  actionsOpen.value = true
  void nextTick(() => { menuItems()[0]?.focus() })
}

function onProjectActionsKeydown(event: KeyboardEvent) {
  const items = menuItems()
  if (!items.length) return
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeProjectActions(true)
    return
  }
  if (event.key === 'Tab') {
    closeProjectActions(false)
    return
  }
  let next = current
  if (event.key === 'ArrowDown') next = (current + 1) % items.length
  else if (event.key === 'ArrowUp') next = (current - 1 + items.length) % items.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = items.length - 1
  else return
  event.preventDefault()
  items[next]?.focus()
}

function closeProjectActionsOnOutside(event: MouseEvent) {
  if (!actionsOpen.value) return
  if (event.target instanceof Node && projectActionsEl.value?.contains(event.target)) return
  closeProjectActions(false)
}
const contextDraft = ref('')
const contextSaving = ref(false)
const contextStatus = ref<'' | 'saved' | 'error'>('')

// Follow remote changes only while the editor still holds the previous text.
watch(() => project.value?.context, (current, previous) => {
  if (editingContext.value && contextDraft.value === (previous || '')) contextDraft.value = current || ''
})

const contextDirty = computed(() => (project.value?.context || '') !== contextDraft.value)
const contextStatusLabel = computed(() => {
  if (contextStatus.value === 'saved') return t('Saved')
  if (contextStatus.value === 'error') return t('Error')
  return ''
})

function startEditContext() {
  if (!project.value) return
  contextDraft.value = project.value.context || ''
  contextStatus.value = ''
  editingContext.value = true
}

function cancelContextEdit() {
  if (!project.value || contextSaving.value) return
  contextDraft.value = project.value.context || ''
  contextStatus.value = ''
  editingContext.value = false
}

async function saveContext() {
  if (!project.value || !contextDirty.value || recordingContext.value) return
  const projectId = project.value.project_id
  const context = contextDraft.value
  contextSaving.value = true
  contextStatus.value = ''
  try {
    await store.updateProject(projectId, { context })
    if (project.value?.project_id !== projectId) return
    contextStatus.value = 'saved'
    editingContext.value = false
    setTimeout(() => { if (contextStatus.value === 'saved') contextStatus.value = '' }, 2000)
  } catch {
    if (project.value?.project_id === projectId) contextStatus.value = 'error'
  } finally {
    contextSaving.value = false
  }
}

// ── Repository ─────────────────────────────────────────────────────────
const repoPickerOpen = ref(false)
const repoSuggestion = ref('')
const repoBusy = ref(false)
const repoError = ref('')
// Auto-managed projects show the section when linked or reviewing a link.
const showRepoSection = computed(() => Boolean(project.value && (!project.value.is_auto || project.value.repo || repoSuggestion.value)))

watch(() => props.projectId, () => {
  closeRepoPicker()
  repoError.value = ''
  // A completion sheet belongs to the project it was opened on.
  closureOpen.value = false
  closureProjectId.value = ''
})

watch(
  () => [project.value?.project_id, router.currentRoute?.value.fullPath],
  () => {
    const route = router.currentRoute?.value
    const proposed = route?.query.linkRepo
    if (!project.value || repoPickerOpen.value || route?.name !== 'project' || route.params.projectId !== project.value.project_id
      || typeof proposed !== 'string' || !proposed.startsWith('/') || proposed.length > 4096) return
    repoSuggestion.value = proposed
    tab.value = 'details'
    openRepoPicker()
    const query = { ...route.query }
    delete query.linkRepo
    void router.replace({ path: route.path, query, hash: route.hash })
  },
  { immediate: true },
)

function closeRepoPicker() {
  repoPickerOpen.value = false
  repoSuggestion.value = ''
}

function openRepoPicker() {
  repoError.value = ''
  repoPickerOpen.value = true
}

async function unlinkRepo() {
  if (!project.value?.repo || repoBusy.value) return
  const projectId = project.value.project_id
  if (!await askConfirm(
    t('Chats in this project stop getting the repository\'s agent instructions and skills. The folder itself is not changed.'),
    { title: t('Unlink repository'), confirmLabel: t('Unlink') },
  )) return
  repoBusy.value = true
  repoError.value = ''
  try {
    await store.updateProject(projectId, { repo_path: '' })
  } catch (e) {
    if (project.value?.project_id === projectId) {
      repoError.value = e instanceof Error ? e.message : t('Could not unlink the repository.')
    }
  } finally {
    repoBusy.value = false
  }
}

async function openRepoInstructions() {
  const repo = project.value?.repo
  if (!repo || repoBusy.value) return
  repoBusy.value = true
  repoError.value = ''
  try {
    const path = await findRepoInstructions(repo.path)
    if (path) await fileViewer.open(path)
    else repoError.value = t('This repository has no AGENTS.md or CLAUDE.md yet.')
  } catch (e) {
    repoError.value = e instanceof Error ? e.message : String(e)
  } finally {
    repoBusy.value = false
  }
}

// ── Actions ────────────────────────────────────────────────────────────
async function newChat() {
  if (!project.value) return
  const chat = await store.newChatInProject(project.value.project_id)
  if (chat) router.push(`/chat/${chat.chat_id}`)
}

function openChat(chatId: string) {
  router.push(`/chat/${chatId}`)
}

function openArchive(chat: { archive_path?: string }) {
  if (!chat.archive_path) return
  fileViewer.open(chat.archive_path)
}

const closureOpen = ref(false)
/** The project the open completion sheet is about, fixed when it opened. */
const closureProjectId = ref('')
const closureEl = ref<HTMLElement | null>(null)
const closureNoteField = ref<HTMLTextAreaElement | null>(null)
const closureOutcome = ref<'completed' | 'stopped'>('completed')
const closureNote = ref('')
const closureBusy = ref(false)
const closureError = ref('')
const openTaskCount = ref<number | null>(null)

useModalFocus(closureEl, closureOpen, {
  initialFocus: closureNoteField,
  onEscape: () => { if (!closureBusy.value) closeClosure() },
})

function closeClosure() {
  if (closureBusy.value) return
  closureOpen.value = false
}

async function doComplete() {
  if (!project.value) return
  closeProjectActions(false)
  closureOutcome.value = 'completed'
  closureNote.value = ''
  closureError.value = ''
  openTaskCount.value = null
  const workspace = project.value.workspace
  const projectId = project.value.project_id
  // The view stays mounted across projects (the rail, Back), so the sheet
  // completes the project it was opened on, never whichever is showing now.
  closureProjectId.value = projectId
  closureOpen.value = true
  try {
    const data = await api.get<{ tasks?: Array<{ id?: string; project_id?: string; status?: string }> }>(
      `/api/tasks?workspace=${encodeURIComponent(workspace)}`,
    )
    if (project.value?.project_id !== projectId) return
    openTaskCount.value = (data?.tasks ?? []).filter(
      (task) => task.id && task.project_id === projectId && task.status && task.status !== 'done',
    ).length
  } catch {
    if (project.value?.project_id === projectId) openTaskCount.value = null
  }
}

async function submitClosure() {
  const projectId = closureProjectId.value
  if (!projectId || closureBusy.value || recordingClosure.value) return
  // The note is optional in the field itself: a blank (or whitespace-only)
  // note closes the project without a note, like the task board's completion sheet.
  const note = closureNote.value.trim()
  closureBusy.value = true
  closureError.value = ''
  try {
    await store.completeProject(projectId, {
      outcome: closureOutcome.value,
      note,
    })
    closureOpen.value = false
    emit('close')
  } catch (e) {
    closureError.value = e instanceof Error ? e.message : t('Could not close the project')
  } finally {
    closureBusy.value = false
  }
}

async function doDelete() {
  if (!project.value) return
  const target = project.value
  closeProjectActions(false)
  await nextTick()
  projectActionsTrigger.value?.focus()
  const chatCount = store.chats.filter(c => c.project_id === target.project_id).length
  if (!await askConfirm(projectDeleteMessage(target, chatCount), {
    title: t('Delete project'),
    confirmLabel: t('Delete project'),
    destructive: true,
  })) return
  try {
    const report = await store.deleteProject(target.project_id)
    store.pushToast({
      chat_id: '',
      title: t('Project deleted'),
      body: projectDeleteToastBody(report),
    })
  } catch (e) {
    store.pushErrorToast(t('Could not delete project'), `${errorMessage(e)}`, { source: { projectId: target.project_id } })
    return
  }
  emit('close')
}

function formatDate(iso: string): string {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleDateString(formatLocale.value, { year: 'numeric', month: 'short', day: 'numeric' })
  } catch {
    return iso.slice(0, 10)
  }
}

// ── Files ──────────────────────────────────────────────────────────────
const fileViewer = useFileViewerStore()
const browseError = ref('')

/** Open the folder browser at this project's own folder. */
async function browseProjectFolder(): Promise<void> {
  if (!project.value) return
  const id = project.value.project_id
  const error = await fileViewer.openProjectFolder(id)
  if (project.value?.project_id === id) browseError.value = error
}

function openContextDoc(): void {
  const path = project.value?.vault_doc_path
  if (path) fileViewer.open(path)
}

async function reloadAll() {
  browseError.value = ''
  await loadAutomations()
}
onMounted(() => {
  document.addEventListener('click', closeProjectActionsOnOutside)
  void reloadAll()
})
onBeforeUnmount(() => {
  document.removeEventListener('click', closeProjectActionsOnOutside)
})
// Re-fetch when the user navigates between projects without unmounting
// the component (Vue keeps it alive across :projectId changes), and when the
// project itself arrives after mount: a deep link renders before the project
// list has loaded.
watch([() => props.projectId, () => project.value?.project_id, () => project.value?.vault_folder], async () => {
  await reloadAll()
})
</script>

<style scoped src="./railMotion.css"></style>

<style scoped>
.project-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  min-width: 0;
  container: project-pane / inline-size;
}

.project-view fieldset {
  border: 0;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.project-view fieldset label {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
}

/* The closure sheet. It used to borrow the task board's sheet classes, which
   are scoped to TaskBoardView and so never reached this component: the sheet
   rendered with no padding, a loose close button and an uppercase radio list. */
.closure-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--border);
}
.closure-head h3 {
  margin: 0;
  font-size: calc(15px * var(--font-scale));
  font-weight: 650;
}
.closure-head .btn-icon { min-width: var(--touch); min-height: var(--touch); }
.closure-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
}
.closure-form .hint { margin: 0; }
.closure-form textarea {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  max-height: 50dvh;
  resize: vertical;
}
.closure-outcome legend {
  margin-bottom: var(--space-1);
  font-size: var(--text-xs);
  color: var(--fg2);
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.closure-error {
  margin: 0;
  color: var(--error-text);
  font-size: var(--text-sm);
}

.project-grid {
  max-width: 920px;
  padding: 36px 42px 64px;
}
.project-heading {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  overflow-wrap: anywhere;
}
.project-heading > div { min-width: 0; flex: 1; }
.project-heading h1 {
  margin: 0;
  font-size: calc(28px * var(--font-scale));
  line-height: 1.22;
  letter-spacing: -0.035em;
}
.project-heading p {
  margin: 6px 0 0;
  color: var(--fg2);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.project-heading button { min-height: var(--touch); }
.project-heading > .sk-line { margin-block: var(--space-3); }
.project-tabs > .sk-line { margin-block: var(--space-4); max-width: 100%; }
.project-tabs, .resources {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0 var(--space-6);
}
.project-tabs {
  margin-top: 22px;
  border-bottom: 1px solid var(--border);
}
.rail-artifacts { text-decoration: none; }
.project-tabs button, .resources button, .resources .rail-artifacts {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-width: var(--touch);
  min-height: var(--touch);
  border: 0;
  background: none;
  color: var(--fg2);
  font: inherit;
  padding: 0;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.project-tabs button { border-bottom: 2px solid transparent; }
.project-tabs button[aria-selected=true] {
  border-color: var(--accent);
  color: var(--fg);
  font-weight: 600;
}
.project-tabs button:hover, .resources button:hover, .resources .rail-artifacts:hover { color: var(--fg); }
.project-create { padding: 0; }
.project-search {
  width: 100%;
  min-height: var(--touch);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg);
  font: inherit;
  font-size: max(16px, var(--text-base));
  padding: 9px 12px;
  margin-bottom: var(--space-2);
}
.attention-count { color: var(--accent); margin-left: var(--space-2); }
.attention {
  background: var(--bg2);
  border-radius: var(--radius);
  padding-inline: 14px;
}
.attention .chat-row > svg:first-child { color: var(--accent); }
.attention .chat-row { padding-block: 14px; }
@container project-pane (max-width: 850px) {
  .project-grid { padding: var(--space-6); }
}
@container project-pane (max-width: 560px) {
  .project-grid { padding: 22px 16px 50px; }
  .project-heading { flex-direction: column; align-items: stretch; }
  .project-heading h1 { font-size: calc(23px * var(--font-scale)); }
  .project-tabs { justify-content: space-between; gap: 4px; margin-top: var(--space-3); font-size: var(--text-sm); }
  .project-tabs button { justify-content: center; }
  .resources { gap: 6px 16px; font-size: var(--text-sm); }
  .row-chevron { display: none; }
  .attention { padding-inline: 10px; }
}
@container project-pane (max-width: 23em) {
  .project-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .project-tabs button { height: 100%; }
}

/* The title row is ItemTitleRow (close, then the rail or the title); the left
   cell only gives it the header's room. */
.header-left { display: flex; align-items: center; min-width: 0; flex: 1; text-align: left; }

@container project-pane (width >= 768px) {
  .project-action-compact { display: none; }
}
@container project-pane (width < 768px) {
  .project-action-inline { display: none; }
  /* Center in the header space between the controls, without spending that
     space on padding to line up with the reading column. */
  .header-left :deep(.title-rail) {
    --title-rail-pad-left: 0px;
    --title-rail-pad-right: 0px;
  }
}

/* The plain title is the shared .pane-title, as on a chat or an automation. */
.project-title {
  margin: 0;
  cursor: text;
}
.project-title-code {
  margin-left: 6px;
  vertical-align: middle;
}

.name-editor { width: min(320px, 60vw); min-width: 0; }
.title-input {
  font-size: var(--text-lg);
  font-weight: 650;
  background: var(--bg);
  border: 1px solid var(--accent);
  border-radius: var(--radius-xs);
  color: var(--fg);
  padding: 4px 8px;
  font-family: var(--font);
  width: 100%;
  min-width: 0;
}

.project-new-chat {
  white-space: nowrap;
}

.project-actions {
  position: relative;
}

.project-actions-menu {
  position: absolute;
  z-index: 40;
  top: calc(100% + var(--space-1));
  right: 0;
  min-width: 10rem;
  padding: var(--space-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  box-shadow: 0 0.75rem 2rem rgb(0 0 0 / 28%);
}

.project-actions-menu button {
  width: 100%;
  min-height: var(--touch);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.project-actions-menu button:hover {
  background: var(--bg3);
}

.project-actions-menu .danger {
  color: var(--error-text);
}

/* Sections, not cards: a 16px heading with its one action on the right, then
   hairline rows. Same vocabulary as Home and the other aligned pages. */
.project-section, .project-rail {
  margin-top: 28px;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  min-height: 30px;
  gap: var(--space-3);
  margin-bottom: var(--space-2);
}

.section-head h3 {
  overflow-wrap: anywhere;
  margin: 0;
  color: var(--fg);
  font-size: var(--text-lg);
  font-weight: 650;
  letter-spacing: -0.02em;
}

.section-count {
  margin-left: var(--space-2);
  color: var(--fg3);
  font-size: var(--text-sm);
  font-weight: 500;
  letter-spacing: 0;
}

.section-hint {
  margin: 2px 0 0;
  color: var(--fg3);
  font-size: var(--text-sm);
}

.section-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: none;
}

.text-action,
.link-btn {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}

.text-action {
  min-height: 32px;
  font-size: var(--text-sm);
}

.text-action:hover:not(:disabled),
.link-btn:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.repo-meta :deep(.host-terminal-link) { color: var(--accent); font-size: var(--text-sm); min-height: 32px; text-decoration: none; }
.repo-meta :deep(.host-terminal-link:hover:not(:disabled)) { text-decoration: underline; text-underline-offset: 3px; }

/* The terminal's button is a block of its own under the section's sentence,
   so it is a 44px target on touch — the same box the chat rail gives it.
   The colour is the page's action colour: this page's actions are links, and
   a quiet grey one alone under a heading would read as prose. */
.project-terminal :deep(.terminal-button) {
  display: block;
  margin-top: var(--space-2);
  color: var(--accent);
}

.text-action:disabled {
  cursor: default;
  opacity: 0.55;
}

.text-action:focus-visible,
.link-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}

.status { font-size: var(--text-xs); color: var(--fg2); }
.status.saved { color: var(--success); }
.status.error { color: var(--error-text); }

.context-display {
  overflow-wrap: anywhere;
  margin: 0;
  max-width: 75ch;
  color: var(--fg);
  font-size: var(--text-base);
  line-height: 1.6;
  white-space: pre-wrap;
}

.context-display--empty {
  color: var(--fg2);
}

.context-textarea {
  width: 100%;
  resize: vertical;
  min-height: 120px;
  font-size: var(--text-base);
  line-height: 1.5;
  padding: 10px 12px;
}

.context-hint {
  margin: var(--space-2) 0 0;
  font-size: var(--text-sm);
  color: var(--fg3);
  overflow-wrap: anywhere;
}

.context-hint .link-btn {
  color: var(--fg2);
  text-decoration: underline;
}

.repo-path { margin: 0; overflow-wrap: anywhere; }
.repo-path code { color: var(--fg); font-family: var(--font-mono); font-size: var(--text-sm); }
.repo-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-3); margin: var(--space-1) 0 0; color: var(--fg2); font-size: var(--text-sm); }
.repo-branch { font-family: var(--font-mono); }
.repo-dirty { display: inline-flex; align-items: center; gap: var(--space-1); }
.repo-dirty-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--warning); }
.repo-clean { color: var(--fg3); }
.repo-missing { margin: var(--space-1) 0 0; color: var(--warning); font-size: var(--text-sm); }
.repo-error { margin: var(--space-2) 0 0; color: var(--error-text); font-size: var(--text-sm); }

.chat-list,
.automation-list {
  display: flex;
  flex-direction: column;
}
.chat-row > svg, .automation-row > svg { flex: none; color: var(--fg2); }
.chat-row + .chat-row, .automation-row + .automation-row { border-top: 1px solid var(--border); }

/* Home's row: title over a status sub-line, time on the right. */
.chat-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  width: 100%;
  min-height: 49px;
  padding: 10px 4px;
  border: 0;
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.chat-row:hover .chat-name { color: var(--accent); }
.chat-row:focus-visible,
.automation-row:focus-visible,
.file-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}
.chat-row.archived { min-height: var(--touch); cursor: default; }
.chat-row.archived .chat-name { color: var(--fg2); font-weight: 500; }
.chat-row.archived:hover .chat-name { color: var(--fg2); }
.chat-row.archived.clickable { cursor: pointer; }
.chat-row.archived.clickable:hover .chat-name { color: var(--accent); }
.chat-row:disabled { opacity: 0.55; }

.chat-row-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.chat-row-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.chat-name {
  min-width: 0;
  overflow: hidden;
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: color 120ms var(--ease);
}

/* Unread is weight, not a digit (chatUnread() is binary). Read rows step back. */
.chat-row:not(.archived) .chat-name:not(.chat-name--unread) {
  color: var(--fg2);
  font-weight: 500;
}

.chat-name--unread {
  color: var(--fg);
  font-weight: 650;
}

.chat-row-sub {
  color: var(--fg2);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}

.chat-row-time {
  flex: none;
  color: var(--fg2);
  font-variant-numeric: tabular-nums;
  font-size: var(--text-sm);
  white-space: nowrap;
}

.pagination {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-top: 10px;
}
.pagination button[aria-disabled='true'] { opacity: 0.5; cursor: not-allowed; }
@media (max-width: 640px) {
  .pagination .btn-small { min-height: var(--touch); }
}
.page-info {
  font-size: var(--text-sm);
  color: var(--fg2);
}

.dot { opacity: 0.5; }

.empty-row {
  margin: 0;
  padding: 12px 2px;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  color: var(--fg3);
  font-size: var(--text-sm);
}

.automation-stale {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-top: var(--space-2);
  padding: var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--warning) 8%, var(--bg2));
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.5;
}
.automation-stale .btn-small { flex: none; }

.automation-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  width: 100%;
  min-height: 56px;
  padding: 9px 2px;
  border: 0;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  font: inherit;
  text-align: left;
}
.automation-row:hover .automation-title { color: var(--accent); }
.automation-row-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.automation-title {
  overflow: hidden;
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.automation-title--paused { color: var(--fg3); }
.automation-row-meta {
  overflow-wrap: anywhere;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  color: var(--fg3);
  font-size: var(--text-sm);
}
.automation-next {
  flex: none;
  color: var(--fg2);
  font-size: var(--text-sm);
  white-space: nowrap;
}

.empty-state {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fg2);
}

/* Rail ----------------------------------------------------------------- */
.project-rail .rail-title {
  margin-top: 0;
}

.rail-path {
  margin: 0;
  overflow-wrap: anywhere;
}

.rail-path code {
  color: var(--fg2);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}

.rail-browse-error {
  color: var(--error-text);
}

@media (pointer: coarse) {
  .text-action,
  .repo-meta :deep(.host-terminal-link) { min-height: var(--touch); min-width: var(--touch); }
}

@container project-pane (max-width: 560px) {
  .chat-row, .automation-row { gap: 9px; min-height: 54px; }
  .automation-row { flex-wrap: wrap; row-gap: 2px; }
  .automation-next { width: 100%; padding-inline-start: 28px; white-space: normal; }
  .project-section { margin-top: 23px; }
  .text-action { min-height: var(--touch); }
}

@media (prefers-reduced-motion: reduce) {
  .chat-name { transition: none; }
}
</style>
