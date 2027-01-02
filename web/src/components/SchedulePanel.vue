<template>
  <div ref="panelEl" class="schedule-panel" :class="{ 'schedule-panel--peek': peekTarget }" data-rail-host>
    <PaneHeader
      v-if="!schedule && !showNew && !peekTarget && !draftId"
      :page-tag="t('Automations')"
      @open-sidebar="emit('open-sidebar')"
    />
    <!-- Like an open chat: no page tag, so on a phone the close,
         title and actions share one row, and Back and the bell fold into ⋯.
         The New automation form has no ⋯ menu, so it keeps them in the header. -->
    <PaneHeader v-else :phone-overflow="!!schedule" @open-sidebar="emit('open-sidebar')">
      <template #title>
        <div class="header-left">
          <!-- The same title row as an open chat: close, then the title rail of
               the workspace's automations (swipe or arrow keys to move along it,
               pull the title down to go back to the list), or the plain title
               when there is nothing to move to. -->
          <ItemTitleRow
            :rail="titleRailOn"
            :always-close="!!peekTarget"
            :close-label="showNew ? t('Close new automation') : t('Close automation')"
            :close-title="showNew ? t('Close') : t('Close automation')"
            @close="closeSchedule"
          >
            <!-- Keyed by automation, so a slide or settle still pending from the
                 last one can never switch away from an automation opened from
                 the sidebar meanwhile. -->
            <TitleRail
              v-if="titleRailOn && schedule"
              :key="schedule.schedule_id"
              ref="titleRailRef"
              :items="titleRail.items.value"
              :current-id="schedule.schedule_id"
              :group-label="t('Automations in this workspace')"
              :busy="titleRail.switching.value"
              @select="onRailSelect"
              @lean="railLean = $event"
              @pull="emit('pull', $event)"
              @pull-end="(dy: number, v: number) => emit('pull-end', dy, v)"
            />
            <span v-else-if="schedule" class="pane-title">{{ scheduleTitle(schedule) }}</span>
            <span v-else-if="draftId" class="pane-title">{{ t('Automation draft') }}</span>
            <span v-else-if="showNew" class="pane-title">{{ t('New automation') }}</span>
            <span v-else class="pane-title">{{ t('Automation') }}</span>
          </ItemTitleRow>
        </div>
      </template>
      <template #actions>
        <template v-if="schedule">
          <!-- The primary action folds into the menu on phones. During
               recovery only the explicit secondary action starts a new run. -->
          <!-- A chat loop is never paused and never run by hand: its one
               action is Stop, which ends it (the loop's row is deleted). -->
          <button
            v-if="isLoop"
            type="button"
            class="btn-small btn-danger"
            :disabled="stoppingLoop"
            @click="onStopLoop"
          >{{ t('Stop loop') }}</button>
          <template v-else>
          <button
            class="btn-small btn-run header-run fold-wide"
            :class="{ 'btn-running': showRunning }"
            :disabled="runButtonDisabled"
            @click="onRunButtonClick"
          >{{ runButtonLabel }}</button>
          <button v-if="!narrowPane" class="btn-small desktop-only" :disabled="actionBlocked(schedule)" @click="onToggleEnabled(schedule)">
            {{ enabledToggleLabel(schedule) }}
          </button>
          <span v-if="narrowPane || canDelete(schedule) || recoveryChat" class="item-menu-slot">
          <ItemHeaderMenu :label="t('More automation actions')">
            <DropdownMenuItem as-child>
              <button
                type="button"
                class="menu-run-item fold-phone"
                :disabled="runButtonDisabled"
                @click="onRunButtonClick"
              >{{ runButtonLabel }}</button>
            </DropdownMenuItem>
            <DropdownMenuItem v-if="recoveryChat && schedule.last_status !== 'retrying'" as-child>
              <button type="button" :disabled="runBlocked(schedule)" @click="runNow(schedule)">{{ t('Start new run') }}</button>
            </DropdownMenuItem>
            <DropdownMenuItem v-if="narrowPane" as-child>
              <button type="button" class="menu-toggle-item" :disabled="actionBlocked(schedule)" @click="onToggleEnabled(schedule)">
                {{ enabledToggleLabel(schedule) }}
              </button>
            </DropdownMenuItem>
            <DropdownMenuItem v-if="canDelete(schedule)" as-child>
              <button type="button" class="danger" :disabled="actionBlocked(schedule)" @click="onDelete(schedule)">{{ t('Delete automation') }}</button>
            </DropdownMenuItem>
          </ItemHeaderMenu>
          </span>
          </template>
        </template>

      </template>
    </PaneHeader>

    <div
      v-if="store.schedulesLoaded && store.scheduleLoadError"
      class="schedule-stale"
      role="status"
    >
      <span>{{ t('Could not refresh automations. Showing the last successful load.') }}</span>
      <button
        type="button"
        class="btn-small"
        :disabled="store.scheduleLoading"
        @click="refreshSchedules"
      >{{ store.scheduleLoading ? t('Retrying…') : t('Retry') }}</button>
    </div>

    <!-- New automation form: the same page grid as the detail view. The
         "what's possible" notes sit at the foot of the preview rail. -->
    <div v-if="draftId" class="scroll-body">
      <AutomationEditorSkeleton v-if="draftLoading" draft />
      <div v-else-if="draftError" class="schedule-load-state" role="alert">{{ draftError }}</div>
      <div v-else-if="draftHref" v-unfold="promptProposalSaved || showCreatedReceipt" class="page-grid page-grid--single">
        <div class="page-main">
          <p>{{ promptProposalSaved ? t('Prompt saved.') : t('Automation created. This draft can no longer create another automation.') }}</p>
          <a :href="draftHref" @click.prevent="openDraftReceipt">{{ t('Open saved automation') }}</a>
        </div>
      </div>
      <div v-else-if="promptProposal" class="page-grid page-grid--single">
        <form class="page-main prompt-display" @submit.prevent="savePromptProposal">
          <h2 class="prompt-label">{{ promptProposal.title || t('Automation') }}</h2>
          <p class="hint">{{ t('Review the proposed prompt. Saving changes the prompt only and does not run the automation.') }}</p>
          <details>
            <summary>{{ t('Show current prompt') }}</summary>
            <p class="full-prompt">{{ promptProposal.current_prompt }}</p>
          </details>
          <div class="form-group">
            <label :for="`${uid}-proposed-prompt`">{{ t('Proposed prompt') }}</label>
            <DictationField @recording="recording.proposal = $event">
              <textarea :id="`${uid}-proposed-prompt`" v-model="promptProposalText" rows="12"
                maxlength="16384" :disabled="promptProposalSaving" />
            </DictationField>
          </div>
          <p v-if="promptProposalError" role="alert">{{ promptProposalError }}</p>
          <div class="form-actions">
            <button type="button" class="btn-small" :disabled="promptProposalSaving" @click="closeSchedule">{{ t('Cancel') }}</button>
            <button type="submit" class="btn-primary" :disabled="!canSavePromptProposal">{{ t('Save prompt') }}</button>
          </div>
        </form>
      </div>
        <NewScheduleForm
          v-else-if="draftSeed"
          :key="draftId"
          ref="draftForm"
          :draft="draftSeed"
          :commit-draft="store.createScheduleDraft"
          @created="onDraftCreated"
          @cancel="closeAfterDraftCancel"
        />
    </div>
    <div v-else-if="showNew" class="scroll-body">
        <NewScheduleForm :key="artifactFilter" :artifact-id="artifactFilter" @created="onCreated" @cancel="closeSchedule">
          <template #rail>
            <details class="rail-section new-about">
              <summary>{{ t('How automations run') }}</summary>
              <div class="new-about-body">
                <p>
                  {{ t('An automation dispatches its prompt on a cadence you choose: at a time of day (daily, weekly, monthly, or once), every N minutes, or only when you click Run.') }}
                </p>
                <p>
                  {{ t('Point it at a') }} <strong>{{ t('project') }}</strong> {{ t('and each run opens a fresh chat there with its own model and provider. Point it at a') }} <strong>{{ t('chat') }}</strong>
                  {{ t('and every run continues that conversation, inheriting its model and mode — the way to keep context between runs.') }}
                </p>
                <p>
                  {{ t('Missed time-of-day runs (the app was off when one was due, or a run stopped before it finished) are caught up on the next launch. Interval runs are not replayed; their cadence just resumes. Any automation can be run on demand, and paused without deleting it.') }}
                </p>
                <p>
                  {{ t('Set') }} <strong>{{ t('Afterwards') }}</strong> {{ t('to archive and a classifier reviews each clean run: routine results with nothing to judge (no proposals, decisions, or warnings) get archived out of the way.') }}
                </p>
              </div>
            </details>
          </template>
        </NewScheduleForm>
    </div>

    <!-- Webhooks: the triggers page. A trigger needs no automation, so the
         page does not wait on the automation list's first load. -->
    <div v-else-if="!scheduleId && overviewPage === 'webhooks'" ref="overviewEl" class="scroll-body overview-body">
      <div class="page-grid page-grid--single automations-switcher-row">
        <AutomationsSwitcher current="webhooks" />
      </div>
      <div class="page-grid page-grid--single automations-page">
        <div class="page-main">
          <WebhookTriggers />
        </div>
      </div>
    </div>

    <div
      v-else-if="store.scheduleLoadError && !store.schedulesLoaded"
      class="schedule-load-state schedule-load-state--error"
      role="alert"
    >
      <p>{{ t('Could not load automations.') }} {{ store.scheduleLoadError }}</p>
      <button type="button" class="btn-small" @click="refreshSchedules">{{ t('Retry') }}</button>
    </div>

    <div v-else-if="!store.schedulesLoaded" class="scroll-body">
      <div v-if="!scheduleId" class="page-grid page-grid--single automations-switcher-row">
        <AutomationsSwitcher :current="overviewPage" />
      </div>
      <AutomationsListSkeleton v-if="!scheduleId" :with-rail="overviewPage === 'schedules'" />
      <AutomationEditorSkeleton v-else />
    </div>

    <!-- Detail -->
    <div v-else-if="schedule" class="scroll-body">
      <div v-if="cardSaveError" class="schedule-load-state" role="alert">
        <p>{{ cardSaveError }}</p>
        <p v-if="editConflict">{{ t('Current:') }} {{ scheduleTitle(schedule) }} · {{ frequencyLabel(schedule) }} · {{ schedule.daily_time_utc }} {{ schedule.timezone_name }}</p>
      </div>
      <!-- Keyed by automation: a step from the rail mounts the page fresh,
           so its arrival animation plays on every step, even two the same way. -->
      <div
        :key="schedule.schedule_id"
        class="page-grid schedule-grid"
        data-rail-lean
        :class="railMotionClass(railLean, railArrival)"
        :style="railLeanStyle(railLean)"
        @animationend="onArrivalEnd"
      >
      <div class="page-main" data-rail-column>
      <p v-if="stopError" class="context-help" role="alert">{{ stopError }}</p>
      <p v-if="!schedule.enabled" class="disabled-banner">
        {{ t('Paused') }} {{ t('— it won\'t run on its own. You can still start a run manually.') }}
      </p>
      <div v-if="editingCard === 'content'" class="card-form content-form">
        <div class="form-group">
          <div class="prop-card-head">
            <h2 :id="`${uid}-prompt-heading`" class="prop-card-name">{{ t('Prompt') }}</h2>
            <span class="esc-hint"><kbd>Esc</kbd> {{ t('cancels') }}</span>
          </div>
          <DictationField @recording="recording.prompt = $event">
            <textarea :id="`${uid}-prompt`" v-model="editData.prompt" :aria-labelledby="`${uid}-prompt-heading`" rows="8"></textarea>
          </DictationField>
        </div>
        <div class="form-group">
          <label :for="`${uid}-title`">{{ t('Name') }}</label>
          <DictationField @recording="recording.title = $event">
            <input :id="`${uid}-title`" v-model="editData.title" type="text" :placeholder="t('e.g. Weekly customer intel sweep')" />
          </DictationField>
        </div>
        <div class="form-group">
          <label :for="`${uid}-description`">{{ t('Description (optional)') }}</label>
          <DictationField @recording="recording.description = $event">
            <textarea :id="`${uid}-description`" v-model="editData.description" rows="2" :placeholder="t('Optional plain-language summary')"></textarea>
          </DictationField>
        </div>
        <ScheduleCommandField v-if="!isLoop || schedule.command" class="form-group" :id="`${uid}-command`" v-model="editData.command" />
        <div class="card-actions">
          <span v-if="cardDirty" class="dirty-flag"><span class="dirty-dot" />{{ t('Unsaved') }}</span>
          <button class="btn-chip" @click="cancelCardEdit">{{ t('Cancel') }}</button>
          <button class="btn-primary" :disabled="!cardDirty || !cardEditValid" @click="saveCardEdit">{{ t('Save') }}</button>
        </div>
      </div>

      <section v-else class="prompt-display">
        <div class="prompt-heading">
          <h2 class="prompt-label">{{ t('Prompt') }}</h2>
          <div class="prompt-actions">
            <button type="button" class="text-link" @click="copyPrompt(schedule.prompt, schedule.schedule_id)">
              {{ promptCopyLabel(schedule.schedule_id) }}
            </button>
            <button v-if="canEditPrompt && !editingCard" type="button" class="text-link" @click="startCardEdit('content')">{{ t('Edit') }}</button>
          </div>
        </div>
        <p v-if="schedule.description" class="schedule-description">{{ schedule.description }}</p>
        <p class="full-prompt">{{ schedule.prompt }}</p>
        <template v-if="schedule.command">
          <h3 class="command-label">{{ t('Command') }} <span class="label-hint">{{ t('runs first, before the prompt') }}</span></h3>
          <pre class="full-command"><code>{{ schedule.command }}</code></pre>
        </template>
      </section>

      <div class="prop-cards">
        <!-- Schedule -->
        <section class="prop-card prop-card-wide" :class="{ 'card-editing': editingCard === 'schedule' }">
          <div class="prop-card-head">
            <h2 class="prop-card-name">{{ t('When') }}</h2>
            <span v-if="editingCard === 'schedule'" class="esc-hint"><kbd>Esc</kbd> {{ t('cancels') }}</span>
            <button
              v-else-if="canEditSchedule && !editingCard"
              type="button"
              class="card-edit"
              :aria-label="t('Edit schedule')"
              @click="startCardEdit('schedule')"
            >{{ t('Edit') }}</button>
          </div>

          <dl v-if="editingCard !== 'schedule'" class="prop-rows">
            <template v-if="isLoop">
              <div class="prop-row">
                <dt>{{ t('Chat') }}</dt>
                <dd><router-link class="text-link" :to="`/chat/${schedule.owner_chat_id}`">{{ ownerChatTitle(schedule) }}</router-link></dd>
              </div>
              <div class="prop-row">
                <dt>{{ t('Runs left') }}</dt><dd>{{ loopRunsLeft(schedule) }}</dd>
              </div>
              <div class="prop-row">
                <dt>{{ t('Ends') }}</dt><dd>{{ loopEndsWhen(schedule, Date.now()) }}</dd>
              </div>
            </template>
            <div class="prop-row">
              <dt>{{ t('Repeats') }}</dt><dd>{{ frequencyLabel(schedule) }}</dd>
            </div>
            <div v-if="showsTimeOfDay(schedule)" class="prop-row">
              <dt>{{ t('At') }}</dt><dd>{{ schedule.daily_time_utc }} · {{ schedule.timezone_name }}</dd>
            </div>
            <div v-if="schedule.frequency !== 'manual'" class="prop-row">
              <dt>{{ t('Next run') }}</dt><dd>{{ nextRunLabel(schedule) }}</dd>
            </div>
            <!-- Interval cadence has no expected slot, so the missed-run check
                 cannot report its health. last_status does instead. A
                 wall-clock entry shows the row too when its last dispatch
                 failed. The missed-run check now counts a failed run as an
                 unserved slot (issue #486), but it still waits out the
                 5-minute grace, and this row names the failure rather than
                 leaving it to a badge. -->
            <div
              v-if="isIntervalSchedule(schedule) || schedule.last_status === 'error' || schedule.last_status === 'skipped' || schedule.last_status === 'retrying'"
              class="prop-row"
            >
              <dt>{{ t('Status') }}</dt><dd>{{ intervalStatusLabel(schedule) }}</dd>
            </div>
            <div class="prop-row">
              <dt>{{ t('Last run') }}</dt>
              <dd>
                {{ schedule.last_dispatched_at ? formatWhen(schedule.last_dispatched_at) : (schedule.last_triggered_on || t('never')) }}
                <span
                  v-if="showRunning && (schedule.last_dispatched_at || schedule.last_run_chat_id)"
                  class="spinner-dot"
                  :title="t('Running now')"
                />
                <router-link
                  v-if="lastRunChat"
                  class="text-link"
                  :to="`/chat/${lastRunChat.chat_id}`"
                > {{ t('· open result') }}</router-link>
              </dd>
            </div>
          </dl>

          <div v-else class="card-form">
            <div class="form-grid">
              <div class="form-group">
                <label :for="`${uid}-frequency`">{{ t('Repeats') }}</label>
                <select :id="`${uid}-frequency`" v-model="editData.frequency">
                  <option value="daily">{{ t('Daily') }}</option>
                  <option value="weekly">{{ t('Weekly') }}</option>
                  <option value="monthly">{{ t('Monthly') }}</option>
                  <option value="once">{{ t('Once') }}</option>
                  <option value="interval">{{ t('Every N minutes') }}</option>
                  <option value="manual">{{ t('Manual (run on click only)') }}</option>
                </select>
              </div>
              <div v-if="editData.frequency === 'once'" class="form-group">
                <label :for="`${uid}-date`">{{ t('Date') }}</label>
                <input :id="`${uid}-date`" v-model="editData.run_at_date" type="date" />
              </div>
              <div v-if="editData.frequency === 'interval'" class="form-group">
                <label :for="`${uid}-interval`">{{ t('Every (minutes)') }}</label>
                <input :id="`${uid}-interval`" v-model.number="editData.interval_minutes" type="number" min="1" />
              </div>
              <div v-if="editShowsTimeOfDay" class="form-group">
                <label :for="`${uid}-time`">{{ t('Time') }}</label>
                <input :id="`${uid}-time`" v-model="editData.time" type="time" :aria-invalid="cardEditBlocked || undefined" />
                <!-- Switching an interval entry to a wall-clock cadence leaves
                     this empty; without a time the automation would save as
                     enabled and never fire. -->
                <p v-if="cardEditBlocked" class="field-hint field-hint--warn">
                  {{ t('Pick a time — this cadence needs one to run.') }}
                </p>
              </div>
              <div v-if="editShowsTimeOfDay" class="form-group">
                <label :for="`${uid}-timezone`">{{ t('Timezone') }}</label>
                <select :id="`${uid}-timezone`" v-model="editData.timezone">
                  <option value="Europe/Zurich">Europe/Zurich</option>
                  <option value="Europe/Rome">Europe/Rome</option>
                  <option value="UTC">UTC</option>
                  <option value="America/New_York">{{ t('US East') }}</option>
                  <option value="America/Los_Angeles">{{ t('US West') }}</option>
                  <option value="Asia/Tokyo">{{ t('Tokyo') }}</option>
                </select>
              </div>
            </div>
            <div v-if="editData.frequency === 'weekly'" class="form-group">
              <label :id="`${uid}-days-label`">{{ t('Days') }}</label>
              <div class="days-row" role="group" :aria-labelledby="`${uid}-days-label`">
                <label v-for="d in allDays" :key="d" class="checkbox-pill" :class="{ active: editData.days_of_week.includes(d) }">
                  <input type="checkbox" :value="d" v-model="editData.days_of_week" hidden />
                  {{ weekdayLabel(d) }}
                </label>
              </div>
            </div>
            <div v-if="editData.frequency === 'monthly'" class="form-group">
              <label :for="`${uid}-day-of-month`">{{ t('Day of month') }}</label>
              <input :id="`${uid}-day-of-month`" v-model.number="editData.day_of_month" type="number" min="1" max="31" placeholder="1-31" />
            </div>
            <div class="card-actions">
              <span v-if="cardDirty" class="dirty-flag"><span class="dirty-dot" />{{ t('Unsaved') }}</span>
              <button class="btn-chip" @click="cancelCardEdit">{{ t('Cancel') }}</button>
              <button class="btn-primary" :disabled="!cardDirty || !cardEditValid" @click="saveCardEdit">{{ t('Save') }}</button>
            </div>
          </div>
        </section>

        <!-- Delivery -->
        <section class="prop-card" :class="{ 'card-editing': editingCard === 'delivery' }">
          <div class="prop-card-head">
            <h2 class="prop-card-name">{{ t('Where it runs') }}</h2>
            <span v-if="editingCard === 'delivery'" class="esc-hint"><kbd>Esc</kbd> {{ t('cancels') }}</span>
            <button
              v-else-if="canEditSchedule && !editingCard"
              type="button"
              class="card-edit"
              :aria-label="t('Edit delivery')"
              @click="startCardEdit('delivery')"
            >{{ t('Edit') }}</button>
          </div>

          <template v-if="editingCard !== 'delivery'">
            <dl class="prop-rows">
              <div class="prop-row">
                <dt>{{ t('Workspace') }}</dt><dd>{{ workspaceDisplayName(schedule.workspace) }}</dd>
              </div>
              <div class="prop-row">
                <dt>{{ t('Deliver to') }}</dt>
                <dd :class="{ 'context-unavailable': contextUnavailable(schedule) }">
                  <router-link v-if="schedule.artifact_id" class="text-link" :to="{ path: '/schedules', query: { artifact_id: schedule.artifact_id } }">{{ contextLabel(schedule) }}</router-link>
                  <template v-else>{{ contextLabel(schedule) }}</template>
                </dd>
              </div>
            </dl>
            <p v-if="contextUnavailable(schedule)" class="context-help">
              {{ t('This target no longer exists — edit to choose an available one.') }}
            </p>
            <div v-if="schedule.scope === 'system'" class="system-workspace-control">
              <!-- A per-workspace routine already has one row per workspace, so
                   its workspace is identity, not a setting: offering to move it
                   would collide with the sibling row. Only a global routine —
                   one whose subject is a shared artifact — gets the choice. -->
              <template v-if="isPerWorkspaceRoutine(schedule)">
                <p class="hint">
                  {{ t('This routine runs once per workspace. You are looking at the {workspace} run; each one can be paused on its own and uses that workspace\'s provider and default model unless you set an override in Engine.').replace('{workspace}', workspaceDisplayName(schedule.workspace)) }}
                </p>
              </template>
              <template v-else>
                <div class="form-group">
                  <label>{{ t('Run this routine in') }}</label>
                  <select :value="schedule.workspace" :disabled="systemWorkspacePending || scheduleUpdating || !!editingCard" @change="onSystemWorkspaceChange">
                    <option v-for="workspace in projectStore.workspaceOptions" :key="workspace.name" :value="workspace.name">
                      {{ workspaceDisplayName(workspace.name) }}
                    </option>
                  </select>
                </div>
                <p v-if="systemWorkspacePending" role="status" aria-live="polite">{{ t('Moving routine…') }}</p>
                <p v-if="systemWorkspaceError" role="alert">{{ systemWorkspaceError }}</p>
                <p class="hint">{{ t('Uses that workspace\'s provider and default model unless you set an override in Engine.') }}</p>
              </template>
            </div>
          </template>

          <div v-else class="card-form">
            <div class="form-group">
              <label>{{ t('Workspace') }}</label>
              <select v-model="editData.workspace" :disabled="scheduleUpdating" @change="onEditWorkspaceChange">
                <option v-for="workspace in projectStore.workspaceOptions" :key="workspace.name" :value="workspace.name">
                  {{ workspaceDisplayName(workspace.name) }}
                </option>
              </select>
            </div>
            <div class="form-group">
              <label>{{ t('Deliver to') }}</label>
              <select v-model="editData.contextKey" :aria-label="t('Deliver to')" :disabled="scheduleUpdating">
                <optgroup v-for="group in contextGroups" :key="group.label" :label="group.label">
                  <option v-for="ctx in group.items" :key="ctx.key" :value="ctx.key">
                    {{ ctx.label || ctx.key }}
                  </option>
                </optgroup>
              </select>
              <p v-if="loadingArtifacts" class="context-help" role="status">{{ t('Loading artifacts…') }}</p>
              <p v-else-if="artifactError" class="context-help" role="alert">
                {{ t('Could not load artifacts.') }} <button type="button" class="btn-small" @click="retryArtifacts">{{ t('Retry') }}</button>
              </p>
              <p v-else-if="missingArtifact" class="context-help" role="alert">{{ t('Artifacts') }}: {{ t('Unavailable') }}</p>
            </div>
            <label v-if="workspaceMoveNeedsDefault">
              <input v-model="acceptDestinationDefault" type="checkbox" :disabled="scheduleUpdating" :aria-label="t('Use destination workspace default model')">
              {{ t('Clear the current model override and use the destination workspace default.') }}
            </label>
            <p v-if="cardSaveError" role="alert">{{ cardSaveError }}</p>
            <div class="card-actions">
              <span v-if="cardDirty" class="dirty-flag"><span class="dirty-dot" />{{ t('Unsaved') }}</span>
              <button class="btn-chip" :disabled="scheduleUpdating" @click="cancelCardEdit">{{ t('Cancel') }}</button>
              <button class="btn-primary" :disabled="scheduleUpdating || !cardDirty || !cardEditValid || (workspaceMoveNeedsDefault && !acceptDestinationDefault)" @click="saveCardEdit">{{ t('Save') }}</button>
            </div>
          </div>
        </section>

        <!-- Engine -->
        <section class="prop-card" :class="{ 'card-editing': editingCard === 'engine' }">
          <div class="prop-card-head">
            <h2 class="prop-card-name">{{ t('Model') }}</h2>
            <span v-if="editingCard === 'engine'" class="esc-hint"><kbd>Esc</kbd> {{ t('cancels') }}</span>
            <button
              v-else-if="canEditEngine && !editingCard"
              type="button"
              class="card-edit"
              :aria-label="t('Edit engine')"
              :disabled="scheduleUpdating"
              @click="startCardEdit('engine')"
            >{{ t('Edit') }}</button>
          </div>

          <dl v-if="editingCard !== 'engine'" class="prop-rows">
            <div class="prop-row">
              <dt>{{ t('Model') }}</dt><dd>{{ modelLabel(schedule) }}</dd>
            </div>
            <div class="prop-row">
              <dt>{{ t('Provider') }}</dt><dd>{{ providerLabel(schedule) }}</dd>
            </div>
          </dl>

          <div v-else class="card-form">
            <!-- An interval run into one existing chat inherits that chat's
                 model and mode — prepare_schedule_chat skips the override — so
                 offering a picker here reported a setting that never took
                 effect. Same rule NewScheduleForm applies on create. -->
            <p v-if="inheritsChatModel" class="hint">
              {{ t('This automation runs inside its chat, so every run uses that chat\'s own model. Change it from the chat\'s model picker.') }}
            </p>
            <template v-else>
              <p v-if="!editModelWorkspaceMatches" class="hint" role="status">{{ t('Switch to {workspace} to choose automation models.').replace('{workspace}', () => editData.workspace) }}</p>
              <div v-else ref="editModelRegion" class="form-group">
                <label>{{ t('Model') }}</label>
                <ModelSelector
                  :key="store.modelTransition"
                  :model-value="editData.model"
                  :sections="scheduleModelSections"
                  :placeholder="editInheritedModelLabel"
                  :empty-placeholder="editInheritedModelLabel"
                  v-on="{ select: editModelSelectionHandler(store.modelTransition) }"
                />
              </div>
              <template v-if="editModelWorkspaceMatches">
                <p v-if="projectStore.workspaceRegistryStatus === 'error'" role="alert">{{ t('Workspace list unavailable.') }}
                  <button type="button" class="btn-small" :aria-label="t('Retry workspace list for automation models')" @click="projectStore.fetchWorkspaces()">{{ t('Retry') }}</button>
                </p>
                <p v-else-if="!store.modelWorkspaceEligible" role="status" :aria-label="t('Automation models')" aria-live="polite">{{ t('Automation models unavailable until this workspace is registered.') }}</p>
                <p v-else-if="store.modelError" role="alert" :aria-label="t('Automation models')">{{ t('Automation models unavailable:') }} {{ store.modelError }}
                  <template v-if="store.modelStale"> {{ t('Previously loaded models may be out of date.') }}</template>
                  <button type="button" class="btn-small" :aria-label="t('Retry automation models')" @click="store.fetchModels()">{{ t('Retry') }}</button>
                </p>
                <p v-else role="status" :aria-label="t('Automation models')" aria-live="polite">{{ store.modelLoading ? (store.modelStale ? t('Loading automation models; previous models may be out of date.') : t('Loading automation models…')) : store.modelEmpty ? t('No models listed; availability is unknown.') : store.models ? t('Automation models loaded. Availability may be incomplete.') : t('Automation models not loaded.') }}</p>
              </template>
              <p class="hint">{{ t('Leave empty to inherit the workspace default.') }}</p>
            </template>
            <div class="card-actions">
              <span v-if="cardDirty" class="dirty-flag"><span class="dirty-dot" />{{ t('Unsaved') }}</span>
              <button class="btn-chip" @click="cancelCardEdit">{{ t('Cancel') }}</button>
              <button class="btn-primary" :disabled="!cardDirty || !cardEditValid || (!inheritsChatModel && !editModelWorkspaceMatches)" @click="saveCardEdit">{{ t('Save') }}</button>
            </div>
          </div>
        </section>

        <!-- Advanced -->
        <section class="prop-card" :class="{ 'card-editing': editingCard === 'advanced' }">
          <div class="prop-card-head">
            <h2 class="prop-card-name">{{ t('Results') }}</h2>
            <span v-if="editingCard === 'advanced'" class="esc-hint"><kbd>Esc</kbd> {{ t('cancels') }}</span>
            <button
              v-else-if="canEditAdvanced && !editingCard"
              type="button"
              class="card-edit"
              :aria-label="t('Edit advanced settings')"
              :disabled="scheduleUpdating"
              @click="startCardEdit('advanced')"
            >{{ t('Edit') }}</button>
          </div>

          <dl v-if="editingCard !== 'advanced'" class="prop-rows">
            <div class="prop-row">
              <dt>{{ t('Afterwards') }}</dt><dd>{{ scheduleSupportsAutoArchive(schedule) ? archiveLabel(schedule.archive_policy) : t('Kept — it runs inside one chat') }}</dd>
            </div>
          </dl>

          <div v-else class="card-form">
            <div v-if="editSupportsAutoArchive" class="form-group">
              <label>{{ t('Archive behavior') }}</label>
              <select v-model="editData.archive_policy">
                <option value="manual">{{ t('Manual, keep as normal chat') }}</option>
                <option value="auto">{{ t('Automatically archive routine results') }}</option>
              </select>
            </div>
            <p v-if="editSupportsAutoArchive" class="hint">
              {{ t('Auto runs a post-run classifier. If it finds proposals, decisions, warnings, or anything useful for the user to judge, the chat stays visible.') }}
            </p>
            <p v-else class="hint">
              {{ t('Runs into one existing chat, so the conversation is kept — auto-archive does not apply to this binding.') }}
            </p>
            <div class="card-actions">
              <span v-if="cardDirty" class="dirty-flag"><span class="dirty-dot" />{{ t('Unsaved') }}</span>
              <button class="btn-chip" @click="cancelCardEdit">{{ t('Cancel') }}</button>
              <button class="btn-primary" :disabled="!cardDirty || !cardEditValid" @click="saveCardEdit">{{ t('Save') }}</button>
            </div>
          </div>
        </section>
      </div>

      </div>

      <!-- Rail: this automation's own run state. The job-run log covers
           background jobs, not routine runs, so there are no per-routine
           totals to show - only what the schedule itself records. -->
      <aside class="page-rail schedule-status-rail" :aria-label="t('Automation status')">
        <DockedWindow id="schedule-status-title" :title="t('Status')">
          <dl class="docked-facts" :class="{ 'docked-facts--end': !lastRunChat && !schedule.missed && scheduleHasRun(schedule) }">
            <div class="docked-fact">
              <dt>{{ t('State') }}</dt>
              <dd v-status-change="schedule.enabled" :class="{ 'docked-attention': scheduleNeedsAttention(schedule) }">{{ scheduleStateLabel(schedule) }}</dd>
            </div>
            <div v-if="schedule.enabled && schedule.frequency !== 'manual'" class="docked-fact">
              <dt>{{ t('Next run') }}</dt><dd>{{ schedule.next_run ? relativeWhen(schedule.next_run) : t('Not scheduled') }}</dd>
            </div>
            <div class="docked-fact">
              <dt>{{ t('Last run') }}</dt><dd>{{ scheduleRailLastRunLabel(schedule) }}</dd>
            </div>
          </dl>
          <div v-if="lastRunChat" class="docked-list docked-list--end">
            <router-link class="docked-row" :to="`/chat/${lastRunChat.chat_id}`">
              <span class="docked-row-title">{{ t('Open last result') }}</span>
              <span class="docked-row-detail">{{ lastRunChat.title || t('Open the chat it ran in') }}</span>
            </router-link>
          </div>
          <p v-if="schedule.last_status === 'retrying'" class="docked-window-note">
            {{ t('A retry is already scheduled.') }}<template v-if="recoveryChat"> {{ t('Open the run chat to manage it.') }}</template>
          </p>
          <p v-else-if="recoveryChat || (schedule.missed && !slotNeverRan(schedule))" class="docked-window-note docked-attention">
            <template v-if="schedule.missed">{{ t('The run due {time} started but failed.').replace('{time}', formatWhen(schedule.last_expected_run)) }} </template>
            <template v-if="recoveryChat">{{ t('Review the failure and retry in the same chat.') }}</template>
            <template v-else>{{ t('Use Run now to start a new run.') }}</template>
          </p>
          <p v-else-if="schedule.missed" class="docked-window-note docked-attention">
            {{ t('A run was due {time} and didn\'t happen. It is caught up on the next launch, or use Run now.').replace('{time}', formatWhen(schedule.last_expected_run)) }}
          </p>
          <p v-else-if="!scheduleHasRun(schedule)" class="docked-window-empty">{{ t('No runs yet.') }}</p>
        </DockedWindow>
      </aside>
      </div>
    </div>

    <!-- The Automations pages (Schedules, Loops), shown when no automation is
         open. Webhooks is its own branch above: it does not wait on the
         automation list. -->
    <div v-else-if="peekTarget" class="schedule-load-state" role="status">
      {{ t('This automation is unavailable in this workspace.') }}
      <button type="button" class="btn-small" @click="refreshSchedules">{{ t('Retry') }}</button>
    </div>
    <div v-else ref="overviewEl" class="scroll-body overview-body">
      <div class="page-grid page-grid--single automations-switcher-row">
        <AutomationsSwitcher :current="overviewPage" />
      </div>
      <AutomationLoopsPage v-if="overviewPage === 'loops'" />
      <AutomationSchedulesPage
        v-else
        :artifact-id="artifactFilter"
        :running-all-missed="runningAllMissed"
        :run-blocked="runBlocked"
        :action-blocked="actionBlocked"
        @toggle="onToggleEnabled"
        @delete="onDelete"
        @run-again="runNow"
        @run-all-missed="runAllMissed"
        @new="emit('new')"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { vStatusChange, vUnfold } from './workflowMotion'
import { formatLocale, locale, t } from '../i18n'
import { offerUndo } from '../lib/listUndo'
import DictationField from './DictationField.vue'
import ScheduleCommandField from './ScheduleCommandField.vue'
import AutomationEditorSkeleton from './AutomationEditorSkeleton.vue'
import DockedWindow from './DockedWindow.vue'
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue'
import { DropdownMenuItem } from 'reka-ui'
import { bindsFixedChat, contextBindsFixedChat, scheduleSupportsAutoArchive } from '../lib/scheduleBinding'
import { useRoute, useRouter } from 'vue-router'
import { useTaskStore } from '../stores/tasks'
import type { ScheduleUpdate } from '../stores/tasks'
import { useProjectStore } from '../stores/projects'
import type { RuntimeProvider, Schedule, ScheduleArchivePolicy } from '../lib/types'
import NewScheduleForm from './NewScheduleForm.vue'
import PaneHeader from './PaneHeader.vue'
import TitleRail from './TitleRail.vue'
import ItemTitleRow from './ItemTitleRow.vue'
import ItemHeaderMenu from './ItemHeaderMenu.vue'
import { listAnchor, roamFocus } from '../lib/listRoaming'
import { railLeanStyle, railMotionClass } from '../lib/titleRail'
import { takeScheduleRailArrival, useScheduleRail } from '../composables/useScheduleRail'
import { availableRunChat, bulkStartEligible, recoveryChatId, relativeWhen, scheduleTitle, slotNeverRan } from '../lib/scheduleList'
import { hasAutomaticRetry } from '../lib/homeLanes'
import { isOwnedLoop, loopEndsWhen, loopRunsLeft } from '../lib/loops'
import ModelSelector from './ModelSelector.vue'
import WebhookTriggers from './WebhookTriggers.vue'
import AutomationsSwitcher from './AutomationsSwitcher.vue'
import AutomationsListSkeleton from './AutomationsListSkeleton.vue'
import AutomationSchedulesPage from './AutomationSchedulesPage.vue'
import AutomationLoopsPage from './AutomationLoopsPage.vue'
import { automationsPageFor, automationsPagePath } from '../lib/automationsNav'
import { providerForModelSection, sectionsFromModelsResponse } from '../lib/modelSections'
import { actionableRunError, isPerWorkspaceRoutine, workspaceForSchedule } from '../lib/automationWorkspace'
import { useWorkspaceSchedules } from '../composables/useWorkspaceSchedules'
import { useScheduleArtifacts } from '../composables/useScheduleArtifacts'
import { isMemoryProject } from '../lib/memoryPass'
import { askConfirm, pendingConfirm } from '../lib/confirm'
import { pendingPrompt } from '../lib/prompt'
import { writeClipboard } from '../lib/codeCopy'
import { effectiveWorkspaceDefaultModel } from '../lib/workspaceOverrides'
import { api } from '../lib/api'
import { parseScheduleHref } from '../lib/appLinks'

const props = defineProps<{ showNew?: boolean; peekTarget?: { kind?: string; id: string; workspace: string } }>()
const emit = defineEmits<{
  (e: 'created'): void
  // The New routine button on the Schedules page: ChatLayout opens the form.
  (e: 'new'): void
  (e: 'open-sidebar'): void
  (e: 'close'): void
  // A downward drag on the title rail, and its release: ChatLayout's pull-to-close.
  (e: 'pull', dy: number): void
  (e: 'pull-end', dy: number, velocity: number): void
}>()

const route = useRoute()
const router = useRouter()
const store = useTaskStore()
const uid = useId()
const projectStore = useProjectStore()
const draftId = computed(() => props.peekTarget?.kind === 'schedule-draft'
  ? props.peekTarget.id : !props.peekTarget && route.name === 'schedule-draft' ? String(route.params.draftId) : '')
type DraftSeed = NonNullable<InstanceType<typeof NewScheduleForm>['$props']['draft']>
type PromptProposal = { state: 'prompt_edit'; draft_id: string; workspace: string; schedule_id: string
  title: string; revision: string; current_prompt: string; prompt: string }
type DraftRead = { state: 'draft'; draft_id: string; workspace: string; fields: DraftSeed['fields'] }
  | { state: 'created'; draft_id: string; href: string }
  | PromptProposal
const draftSeed = ref<DraftSeed | null>(null)
const draftForm = ref<InstanceType<typeof NewScheduleForm> | null>(null)
const promptProposal = ref<PromptProposal | null>(null)
const promptProposalText = ref('')
const promptProposalSaving = ref(false)
const promptProposalSaved = ref(false)
const promptProposalError = ref('')
const promptProposalConflict = ref(false)
const recording = ref({ proposal: false, title: false, description: false, prompt: false })
const dictating = computed(() => Object.values(recording.value).some(Boolean))
const canSavePromptProposal = computed(() => !dictating.value && !!promptProposal.value && !promptProposalSaving.value
  && !promptProposalConflict.value && !!promptProposalText.value.trim()
  && promptProposalText.value !== promptProposal.value.current_prompt)
const draftLoading = ref(false)
const draftError = ref('')
const draftHref = ref('')
const showCreatedReceipt = ref(false)
let draftGeneration = 0
watch([draftId, () => projectStore.activeWorkspace], async ([id, workspace]) => {
  const generation = ++draftGeneration
  draftSeed.value = null
  promptProposal.value = null
  promptProposalText.value = ''
  promptProposalSaving.value = false
  promptProposalSaved.value = false
  promptProposalError.value = ''
  promptProposalConflict.value = false
  draftHref.value = ''
  showCreatedReceipt.value = false
  draftError.value = ''
  draftLoading.value = !!id
  if (!id) return
  try {
    const result = await api.get<DraftRead>(`/api/schedule-drafts/${id}`)
    if (generation !== draftGeneration) return
    if (result.draft_id !== id) throw new Error('Invalid draft response')
    if (result.state === 'created' && parseScheduleHref(result.href)) {
      draftHref.value = result.href
    } else if (result.state === 'prompt_edit' && result.workspace === workspace
      && /^[A-Za-z0-9_-]{1,128}$/.test(result.schedule_id) && result.revision
      && typeof result.current_prompt === 'string' && typeof result.prompt === 'string') {
      promptProposal.value = result
      promptProposalText.value = result.prompt
    } else if (result.state === 'draft' && result.fields && result.workspace === workspace) {
      draftSeed.value = { draftId: id, workspace: result.workspace, fields: result.fields }
    } else if ((result.state === 'draft' || result.state === 'prompt_edit') && result.workspace !== workspace) {
      draftError.value = t('This draft belongs to another workspace. Switch to its workspace and reopen the link.')
    } else throw new Error('Invalid draft response')
  } catch (error) {
    if (generation === draftGeneration) draftError.value = looksLikeConflict(error)
      ? t('The saved automation changed. Ask for a new proposal.')
      : t('This draft is unavailable or has expired.')
  } finally {
    if (generation === draftGeneration) draftLoading.value = false
  }
}, { immediate: true, flush: 'sync' })
function looksLikeConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 409
}
async function canCloseDraft() {
  if (promptProposalSaving.value) return false
  if (draftForm.value && !(await draftForm.value.requestClose())) return false
  return !promptProposal.value || promptProposalText.value === promptProposal.value.prompt
    || await askConfirm(t('Discard your unsaved changes?'))
}
async function savePromptProposal() {
  const proposal = promptProposal.value
  if (!proposal || !canSavePromptProposal.value) return
  const generation = draftGeneration
  promptProposalSaving.value = true
  promptProposalError.value = ''
  try {
    await store.updateSchedule(proposal.schedule_id, {
      prompt: promptProposalText.value, revision: proposal.revision,
    })
    if (generation !== draftGeneration) return
    promptProposal.value = null
    promptProposalSaved.value = true
    draftHref.value = `/schedules/${encodeURIComponent(proposal.schedule_id)}`
  } catch (error) {
    if (generation === draftGeneration) {
      promptProposalConflict.value = looksLikeConflict(error)
      promptProposalError.value = promptProposalConflict.value
        ? t('The saved automation changed. Ask for a new proposal.')
        : t('Could not save the prompt. Your edits are still here.')
    }
  } finally {
    if (generation === draftGeneration) promptProposalSaving.value = false
  }
}
const unregisterDraftRoute = router.beforeEach(async (to, from) => {
  if (props.peekTarget || from.name !== 'schedule-draft' || to.fullPath === from.fullPath) return true
  return canCloseDraft()
})
const unregisterDraftWorkspace = projectStore.registerWorkspaceSwitchGuard(async () => {
  if (props.peekTarget || !draftId.value) return true
  return canCloseDraft()
})
onUnmounted(() => { draftGeneration++; unregisterDraftRoute(); unregisterDraftWorkspace() })
function onDraftCreated(receipt?: { schedule: Schedule; href: string }) {
  if (!receipt || parseScheduleHref(receipt.href) !== receipt.schedule?.schedule_id) {
    draftError.value = t('The automation was created, but its saved address was unavailable. Open Automations to find it.')
    draftSeed.value = null
    return
  }
  draftSeed.value = null
  // The full-page editor redirects immediately. Only the peek keeps this receipt.
  showCreatedReceipt.value = !!props.peekTarget
  draftHref.value = receipt.href
  if (!props.peekTarget) void nextTick(() => router.replace(receipt.href))
}
function openDraftReceipt() {
  if (draftHref.value) void router.push(draftHref.value)
}
function closeAfterDraftCancel() {
  if (props.peekTarget) emit('close')
  else {
    draftSeed.value = null
    void nextTick(() => router.push('/schedules'))
  }
}
const systemWorkspacePending = ref(false)
const systemWorkspaceError = ref('')
let systemWorkspaceSequence = 0
let cardSaveSequence = 0
const cardSaveError = ref('')
let workspaceSequence = 0
watch(() => projectStore.activeWorkspace, () => { workspaceSequence++ }, { flush: 'sync' })

const allDays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
function weekdayLabel(day: string) {
  return locale.value === 'en' ? day : t(day.charAt(0).toUpperCase() + day.slice(1))
}
// Properties are edited one card at a time ('' = nothing being edited), so the
// rest of the panel stays readable and the way out is always on screen.
type EditCard = '' | 'schedule' | 'delivery' | 'engine' | 'advanced' | 'content'
const editingCard = ref<EditCard>('')
// Serialised editData as it looked when the card opened, for the dirty check.
const editBaseline = ref('')
const editRevision = ref<string | undefined>()
const editConflict = ref(false)
const copiedPromptKey = ref('')
const startingBySchedule = ref<Set<string>>(new Set())
const runningAllMissed = ref(false)
// schedule_id -> chat_id while the linked chat is still streaming
const runningBySchedule = ref<Record<string, string>>({})
const editData = ref({
  workspace: '',
  title: '',
  description: '',
  time: '',
  prompt: '',
  command: '',
  timezone: 'Europe/Zurich',
  frequency: 'daily',
  interval_minutes: 10,
  days_of_week: [] as string[],
  day_of_month: null as number | null,
  run_at_date: '',
  contextKey: '',
  model: '',
  archive_policy: 'manual' as ScheduleArchivePolicy,
})

// Schedules change state server-side (last_status / next_run / missed), so
// refresh them periodically while the panel is open. next_run is always
// computed forward from "now" on the server, so a tab left open across a fire
// time (or asleep overnight) otherwise keeps showing a stale "next run" that
// has drifted into the past.
let pollTimer: number | undefined
let copiedPromptTimer: number | undefined

function refreshSchedules() {
  store.fetchSchedules().catch(() => {})
}

// Also the 30 s poll tick: a hidden tab skips it, and becoming visible again
// refetches at once, so a background tab stops asking for rows nobody sees.
function onVisibilityChange() {
  if (document.visibilityState === 'visible') refreshSchedules()
}

// Escape always leaves the open card. Stop it here so it doesn't also fall
// through to whatever else listens for Escape and close the whole panel.
function onEditKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !editingCard.value || event.isComposing || event.keyCode === 229) return
  if (pendingConfirm.value || pendingPrompt.value || document.querySelector('[data-dismissable-layer]')) return
  if (editingCard.value === 'engine'
    && editModelRegion.value?.querySelector('.model-selector__trigger[aria-expanded="true"]')) return
  event.stopPropagation()
  event.preventDefault()
  void cancelCardEdit()
}

// The header folds its pause toggle into the ⋯ menu on a pane this narrow.
// Measured here rather than by a container query: the menu is portalled out of
// the pane, where a container query never matches, so it and the inline
// button must be chosen by the same script flag, exactly one of them drawn.
const NARROW_PANE_PX = 820
const panelEl = ref<HTMLElement | null>(null)
const narrowPane = ref(false)
let paneObserver: ResizeObserver | undefined

onMounted(() => {
  const measure = () => { const w = panelEl.value?.clientWidth ?? 0
    narrowPane.value = w > 0 && w <= NARROW_PANE_PX }
  measure()
  if (panelEl.value && typeof ResizeObserver !== 'undefined') {
    paneObserver = new ResizeObserver(measure)
    paneObserver.observe(panelEl.value)
  }
  if (!store.schedulesLoaded && !store.scheduleLoading) refreshSchedules()
  pollTimer = window.setInterval(onVisibilityChange, 30_000)
  document.addEventListener('visibilitychange', onVisibilityChange)
  document.addEventListener('keydown', onEditKeydown, true)
})

onUnmounted(() => {
  paneObserver?.disconnect()
  systemWorkspaceSequence++
  cardSaveSequence++
  if (pollTimer !== undefined) window.clearInterval(pollTimer)
  if (copiedPromptTimer !== undefined) window.clearTimeout(copiedPromptTimer)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  document.removeEventListener('keydown', onEditKeydown, true)
})

const scheduleId = computed(() => props.peekTarget?.kind === 'schedule-draft' ? '' : props.peekTarget?.id || (route.params.scheduleId as string) || '')
const schedule = computed(() =>
  store.schedules.find(s => s.schedule_id === scheduleId.value && !store.pendingScheduleDeletes.has(s.schedule_id) && (!props.peekTarget
    || workspaceForSchedule(s, projectStore.chats, projectStore.projects) === props.peekTarget.workspace)) || null,
)
const scheduleUpdating = computed(() => store.updatingSchedules.has(scheduleId.value))
watch(schedule, (s, previous) => {
  if (props.peekTarget) return
  if (s && previous?.schedule_id === s.schedule_id) return
  // An entry migrated from a loop may carry no workspace of its own; the
  // helper falls back to the bound chat's, which is where loops kept it.
  const targetWs = s
    ? workspaceForSchedule(s, projectStore.chats, projectStore.projects)
    : undefined
  if (targetWs && targetWs !== projectStore.activeWorkspace) {
    projectStore.activeWorkspace = targetWs
  }
}, { immediate: true })

// The title rail: the workspace's automations in the sidebar's order. The panel
// stays mounted across automations, so an arrival from the rail is read on each
// change of automation rather than at setup.
const artifactFilter = computed(() => {
  const id = route.query.artifact_id
  return !props.peekTarget && route.path.startsWith('/schedules') && typeof id === 'string' ? id : ''
})
const titleRail = useScheduleRail(() => scheduleId.value, () => artifactFilter.value)
const titleRailOn = computed(() => !props.peekTarget && !props.showNew && titleRail.items.value.length > 1)
const titleRailRef = ref<InstanceType<typeof TitleRail> | null>(null)
const railLean = ref(0)
const railArrival = ref<-1 | 1 | 0>(0)
async function onRailSelect(id: string): Promise<void> {
  try {
    await titleRail.select(id)
  } catch {
    railLean.value = 0
  }
}
// Only the page's own arrival ends it, not an animation bubbling up from inside it.
function onArrivalEnd(e: AnimationEvent): void {
  if (e.target === e.currentTarget) railArrival.value = 0
}
watch(scheduleId, () => {
  systemWorkspaceSequence++
  cardSaveSequence++
  cardSaveError.value = ''
  systemWorkspacePending.value = false
  systemWorkspaceError.value = ''
  railLean.value = 0
  railArrival.value = takeScheduleRailArrival()
  editingCard.value = ''
  editBaseline.value = ''
  copiedPromptKey.value = ''
  purgeFinishedRuns()
})

const isStarting = computed(() =>
  scheduleId.value ? startingBySchedule.value.has(scheduleId.value) : false,
)

const runningChatId = computed(() => {
  const id = scheduleId.value && runningBySchedule.value[scheduleId.value]
  const chat = id && projectStore.chatById(id)
  return chat && !chat.archived && chat.local !== false ? chat.chat_id : undefined
})

const showRunning = computed(() => {
  if (isStarting.value) return true
  const chatId = runningChatId.value
  return chatId ? projectStore.isChatStreaming(chatId) : false
})

const lastRunChat = computed(() => schedule.value && availableRunChat(schedule.value, projectStore.chats))
const recoveryChat = computed(() => schedule.value && lastRunChat.value && !showRunning.value ? recoveryChatId(schedule.value) : null)
const runButtonDisabled = computed(() => showRunning.value ? !runningChatId.value
  : !recoveryChat.value && !!schedule.value && runBlocked(schedule.value))
const runButtonLabel = computed(() => showRunning.value ? t('Running...') : recoveryChat.value ? t('Open run chat') : t('Run now'))

function purgeFinishedRuns() {
  const next: Record<string, string> = {}
  for (const [sid, chatId] of Object.entries(runningBySchedule.value)) {
    if (projectStore.isChatStreaming(chatId)) next[sid] = chatId
  }
  runningBySchedule.value = next
}

const lastStreamingBySchedule = ref<Record<string, boolean>>({})

watch(
  () => Object.entries(runningBySchedule.value).map(([sid, chatId]) => ({
    sid,
    streaming: projectStore.isChatStreaming(chatId),
  })),
  (entries) => {
    const next = { ...runningBySchedule.value }
    let changed = false
    for (const { sid, streaming } of entries) {
      const wasStreaming = lastStreamingBySchedule.value[sid] ?? false
      lastStreamingBySchedule.value[sid] = streaming
      if (wasStreaming && !streaming && next[sid]) {
        delete next[sid]
        changed = true
      }
    }
    if (changed) runningBySchedule.value = next
  },
  { deep: true },
)

// The Automations pages: which one the route shows, and the missed routines
// Run all starts (the Schedules page's notice).
const workspaceSchedules = useWorkspaceSchedules(() => artifactFilter.value)
const missedSchedules = computed(() => workspaceSchedules.value.filter(bulkStartEligible))
const overviewPage = computed(() => automationsPageFor(route.path, schedule.value))
const overviewLocation = computed(() => artifactFilter.value
  ? { path: '/schedules', query: { artifact_id: artifactFilter.value } }
  : automationsPagePath(overviewPage.value))

// Moving between the three pages moves focus to the new page's heading, the
// way a page load would, so a screen reader hears where it landed. Not from
// the phone switcher: a segment keeps focus, like a tab.
watch(overviewPage, async () => {
  if (scheduleId.value || props.showNew) return
  const from = document.activeElement
  await nextTick()
  if (from instanceof Element && from.closest('.automations-switcher')) return
  const heading = overviewEl.value?.querySelector<HTMLElement>('[data-page-heading], h2')
  if (!heading) return
  if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1')
  heading.focus({ preventScroll: true })
})

function archiveLabel(policy: ScheduleArchivePolicy | undefined): string {
  return policy === 'auto'
    ? t('Archived when there is nothing to judge')
    : t('Kept as a normal chat')
}

function formatWhen(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  const diffMs = d.getTime() - Date.now()
  const past = diffMs < 0
  const absMin = Math.round(Math.abs(diffMs) / 60000)
  const [amount, unit] = absMin < 60 ? [absMin, 'minute'] as const
    : absMin < 60 * 24 ? [Math.round(absMin / 60), 'hour'] as const
      : [Math.round(absMin / 1440), 'day'] as const
  const clock = d.toLocaleString(formatLocale.value, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
  if (absMin < 1) return clock
  if (locale.value !== 'en') {
    const offset = new Intl.RelativeTimeFormat(formatLocale.value, { style: 'short' }).format(past ? -amount : amount, unit)
    return `${clock} (${offset})`
  }
  const rel = `${amount}${unit[0]}`
  return past ? `${clock} (${rel} ago)` : `${clock} (in ${rel})`
}

function scheduleNeedsAttention(s: Schedule): boolean {
  return Boolean(s.missed)
    || actionableRunError(s)
    || s.last_status === 'skipped'
    || s.last_status === 'missing-chat'
}

function scheduleStateLabel(s: Schedule): string {
  if (s.missed) return slotNeverRan(s) ? t('Missed a run') : t('Last run failed')
  if (!s.enabled) return t('Paused')
  if (s.last_status === 'running' || showRunning.value) return t('Running')
  if (s.last_status === 'retrying') return t('Retrying')
  if (scheduleNeedsAttention(s)) return intervalStatusLabel(s).replace(/^./, c => c.toUpperCase())
  if (s.frequency === 'manual') return t('Runs on demand')
  return t('Scheduled')
}


const scheduleModelSections = computed(() => sectionsFromModelsResponse(store.models))
const editModelProvider = ref<RuntimeProvider | ''>('')
const editModelRegion = ref<HTMLElement | null>(null)
const editModelWorkspaceMatches = computed(() => !!editData.value.workspace && editData.value.workspace === projectStore.activeWorkspace)

watch(() => store.modelTransition, transition => {
  const region = editModelRegion.value
  const focused = document.activeElement
  const restore = !!focused && !!region?.querySelector('.model-selector__popover')?.contains(focused)
  void nextTick(() => nextTick(() => {
    if (restore && transition === store.modelTransition && region?.isConnected
      && (document.activeElement === document.body || document.activeElement === focused)) {
      region.querySelector<HTMLButtonElement>('.model-selector__trigger')?.focus()
    }
  }))
  if (editingCard.value === 'engine' && !inheritsChatModel.value && editModelWorkspaceMatches.value
    && store.modelWorkspaceEligible && !store.modelLoading && !store.models) void store.fetchModels()
}, { flush: 'sync' })

function editModelSelectionHandler(transition: number) {
  return (value: string | string[], section: string) => {
    if (transition === store.modelTransition && editModelWorkspaceMatches.value && store.modelWorkspaceEligible) selectScheduleModel(value, section)
  }
}

const editWorkspaceConfig = computed(() =>
  projectStore.workspaceOptions.find(workspace => workspace.name === editData.value.workspace),
)
const editInheritedModelLabel = computed(() => {
  const workspace = editWorkspaceConfig.value
  const provider = projectStore.workspaceProviderOptions.find(
    option => option.value === workspace?.default_provider,
  )?.label || workspace?.default_provider || t('provider')
  const model = effectiveWorkspaceDefaultModel(workspace, editModelWorkspaceMatches.value ? store.models : null)
  return model
    ? t('Inherit {provider} / {model}').replace(/\{(provider|model)\}/g, (_, key) => key === 'model' ? model : provider)
    : t('Inherit {provider} default').replace('{provider}', () => provider)
})

function selectScheduleModel(value: string | string[], sectionKey: string) {
  editData.value.model = Array.isArray(value) ? value[0] || '' : value
  editModelProvider.value = providerForModelSection(sectionKey)
}

const { group: artifactGroup, loading: loadingArtifacts, failed: artifactError, retry: retryArtifacts } =
  useScheduleArtifacts(() => editingCard.value === 'delivery' ? editData.value.workspace : '')
const missingArtifact = computed(() => editingCard.value === 'delivery' && editData.value.contextKey.startsWith('artifact:')
  && !artifactGroup.value.items.some(item => item.key === editData.value.contextKey))
const contextGroups = computed(() => {
  const groups: { label: string; items: { key: string; label: string }[] }[] = []
  const workspace = editData.value.workspace || schedule.value?.workspace || projectStore.activeWorkspace
  const projects = projectStore.projects.filter(p => p.workspace === workspace && !isMemoryProject(p))
  const projItems = projects.map(p => ({
    key: `proj:${p.project_id}`,
    label: p.name,
  }))
  if (projItems.length) groups.push({ label: t('Projects (new chat per run)'), items: projItems })
  if (artifactGroup.value.items.length) groups.push(artifactGroup.value)
  const webItems: { key: string; label: string }[] = []
  for (const p of projects) {
    const pChats = projectStore.projectChats(p.project_id)
    for (const c of pChats) {
      webItems.push({ key: `web:${c.chat_id}`, label: `${p.name} / ${c.title}` })
    }
  }
  if (webItems.length) groups.push({ label: t('Fixed Web Chat'), items: webItems })
  return groups
})

function promptTitle(prompt: string): string {
  const first = prompt.split('\n')[0].trim()
  return first.length > 60 ? first.slice(0, 57) + '...' : first
}

function scheduleHasRun(s: Schedule): boolean {
  return Boolean(s.last_dispatched_at || s.last_triggered_on || s.last_run_chat_id)
}

function scheduleRailLastRunLabel(s: Schedule): string {
  if (s.last_dispatched_at) return relativeWhen(s.last_dispatched_at)
  if (s.last_triggered_on) return s.last_triggered_on
  return s.last_run_chat_id ? t('Time not reported') : t('Never')
}

function nextRunLabel(s: Schedule): string {
  if (!s.enabled) return t('Paused')
  if (!s.next_run) return '—'
  // Interval cadence is measured from the last run, and a run skipped because
  // the chat was busy leaves next_run in the past. Say "as soon as the chat is
  // free" rather than rendering a stale absolute time as if it were upcoming.
  if (isIntervalSchedule(s) && new Date(s.next_run).getTime() <= Date.now()) {
    return s.last_status === 'busy' ? t('when the chat is free') : t('due now')
  }
  try {
    const d = new Date(s.next_run)
    const when = new Intl.DateTimeFormat(formatLocale.value, {
      weekday: 'short', day: 'numeric', month: 'short',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d)
    const rel = relativeWhen(s.next_run).split(' · ')[1]
    return rel ? `${when} · ${rel}` : when
  } catch {
    return s.next_run
  }
}

function inheritedLabel(value: string | undefined, fromChat: boolean): string {
  return (fromChat ? t('{value} · inherits the target chat') : t('{value} · inherits the workspace default'))
    .replace('{value}', () => value ?? '')
}

function modelLabel(s: Schedule): string {
  if (isIntervalSchedule(s) && s.web_chat_id) {
    // A chat-bound interval run always uses the chat's own settings; the
    // backend ignores a model stored here, so never present one as active.
    return s.effective_model
      ? t('{model} (from the target chat)').replace('{model}', () => s.effective_model!)
      : t('From the target chat')
  }
  if (s.model) return s.model
  return inheritedLabel(s.effective_model || t('Provider default'), Boolean(s.web_chat_id))
}

function workspaceDisplayName(workspace?: string): string {
  return workspace
    ? workspace.charAt(0).toUpperCase() + workspace.slice(1)
    : t('Workspace')
}

function providerLabel(s: Schedule): string {
  const inheritedProvider = s.web_chat_id
    ? s.effective_provider
    : projectStore.workspaceOptions.find(workspace => workspace.name === s.workspace)?.default_provider
      || s.effective_provider
  const providerValue = s.web_chat_id ? inheritedProvider : s.provider || inheritedProvider || 'claude'
  const label = projectStore.workspaceProviderOptions.find(
    option => option.value === providerValue,
  )?.label || providerValue
  if (s.web_chat_id) return inheritedLabel(label, true)
  return s.provider ? label || s.provider : inheritedLabel(label, false)
}

// An interval entry bound to one existing chat runs inside it and inherits its
// model/mode; `prepare_schedule_chat` deliberately skips the override. Mirrors
// NewScheduleForm's `inheritsChatModel`.
const inheritsChatModel = computed(() => {
  const s = schedule.value
  return !!s && bindsFixedChat(s.frequency, s.web_chat_id, s.web_project_id)
})

function isIntervalSchedule(s: Schedule): boolean {
  return s.frequency === 'interval'
}

// Interval cadence is relative and manual never auto-fires, so neither has a
// time of day or a timezone to show.
function showsTimeOfDay(s: Schedule): boolean {
  return s.frequency !== 'manual' && !isIntervalSchedule(s)
}

const editShowsTimeOfDay = computed(
  () => editData.value.frequency !== 'manual' && editData.value.frequency !== 'interval',
)

// Archiving the chat an interval is bound to makes the next run fork a
// replacement and archive that too, so the dispatcher refuses to archive these.
// The setting was still offered and still rendered as "automatic", describing
// behaviour that never happened. A project-bound interval opens a fresh chat
// per run and is exactly what auto-archive is for, so only this binding is out.
const editSupportsAutoArchive = computed(
  () => !contextBindsFixedChat(editData.value.frequency, editData.value.contextKey),
)
watch(editSupportsAutoArchive, (supported) => {
  if (!supported) editData.value.archive_policy = 'manual'
})

// An interval entry has no `daily_time_utc`, so editing one to a wall-clock
// cadence starts with the time field empty. Saving that persisted an empty
// `daily_time_utc`, which `compute_next_run` cannot parse — leaving an
// automation that reads as enabled in the UI and silently never fires. Every
// Save in this panel sends the whole payload, so all of them are gated.
const cardEditValid = computed(
  () => !dictating.value && !editConflict.value && !missingArtifact.value && (!editShowsTimeOfDay.value || /^\d{2}:\d{2}$/.test(editData.value.time || ''))
    && (editData.value.frequency !== 'once' || !!editData.value.run_at_date),
)
const cardEditBlocked = computed(() => cardDirty.value && editShowsTimeOfDay.value
  && !/^\d{2}:\d{2}$/.test(editData.value.time || ''))

function enabledToggleLabel(s: Schedule): string {
  return s.enabled ? t('Pause') : t('Resume')
}

// Interval entries have no expected slot, so the missed-run check cannot speak
// for them. last_status is the server's health report instead. A wall-clock
// entry lands here too when its last dispatch failed (the run's outcome is
// stamped back onto the row), which the missed badge alone does not explain.
function intervalStatusLabel(s: Schedule): string {
  if (s.last_status === 'missing-chat') return t('stopped — chat missing')
  if (s.last_status === 'busy') return t('waiting — chat busy')
  if (s.last_status === 'running') return t('run in progress…')
  if (s.last_status === 'error') return t('last run failed')
  // `_schedule_dispatch_status` reports "skipped" when the run reached the
  // provider but stopped short of a result: an approval card, an
  // AskUserQuestion, or a deferred retry after a quota rejection. Without an
  // arm here it fell through to "waiting for first run", so an automation that
  // had run many times and was blocked on a prompt read as one that had never
  // run at all.
  if (s.last_status === 'skipped') return t('last run needs you — check the chat')
  // schedules.RUN_STATUS_RETRYING: a network retry is armed in the run chat.
  if (s.last_status === 'retrying') return t('retrying automatically')
  if (s.last_status === 'ok') return t('ok')
  return s.enabled ? t('waiting for first run') : t('never ran')
}

function frequencyLabel(s: Schedule): string {
  if (s.frequency === 'manual') return t('Only when you run it')
  if (s.frequency === 'interval') return t('Every {n} min').replace('{n}', String(s.interval_minutes))
  if (s.frequency === 'once') return s.run_at_date ? t('Once, on {date}').replace('{date}', s.run_at_date) : t('Once')
  if (s.frequency === 'monthly') return t('Monthly, day {n}').replace('{n}', String(s.day_of_month))
  if (s.frequency === 'weekly') {
    if (s.days_of_week?.length) return `${t('Weekly')} (${s.days_of_week.map(weekdayLabel).join(', ')})`
    return t('Weekly')
  }
  return t('Daily')
}

function contextLabel(s: Schedule): string {
  if (s.artifact_id) return `${t('Artifacts')}: ${s.context_label || s.artifact_id}`
  if (s.web_project_id) {
    const proj = projectStore.projects.find(p => p.project_id === s.web_project_id)
    if (proj) return t('A new chat in {project} each run').replace('{project}', () => proj.name)
  }
  if (s.web_chat_id) {
    const chat = projectStore.chats.find(c => c.chat_id === s.web_chat_id)
    if (chat) return t('Continues “{chat}”').replace('{chat}', () => chat.title || t('Untitled chat'))
  }
  if (s.context_label) return s.context_label
  return t('General')
}

function contextUnavailable(s: Schedule): boolean {
  // The server states this outright. Inferring it from context_label was
  // wrong: that field is always set, so a stale target rendered as an
  // ordinary one and the indicator never appeared.
  if (s.context_available !== undefined) return !s.context_available
  if (s.context_label) return false
  if (s.web_project_id) {
    return !projectStore.projects.some(p => p.project_id === s.web_project_id)
  }
  if (s.web_chat_id) {
    return !projectStore.chats.some(c => c.chat_id === s.web_chat_id)
  }
  return false
}

async function copyPrompt(prompt: string, key: string) {
  const copied = await writeClipboard(prompt)
  if (copied) {
    copiedPromptKey.value = key
    if (copiedPromptTimer !== undefined) window.clearTimeout(copiedPromptTimer)
    copiedPromptTimer = window.setTimeout(() => {
      if (copiedPromptKey.value === key) copiedPromptKey.value = ''
    }, 1800)
    return
  }
  copiedPromptKey.value = `error:${key}`
  if (copiedPromptTimer !== undefined) window.clearTimeout(copiedPromptTimer)
  copiedPromptTimer = window.setTimeout(() => {
    if (copiedPromptKey.value === `error:${key}`) copiedPromptKey.value = ''
  }, 1800)
}

function promptCopyLabel(key: string): string {
  if (copiedPromptKey.value === key) return t('Copied')
  if (copiedPromptKey.value === `error:${key}`) return t('Copy failed')
  return t('Copy')
}

function contextKeyFor(s: Schedule): string {
  if (s.artifact_id) return `artifact:${s.artifact_id}`
  if (s.web_project_id) return `proj:${s.web_project_id}`
  if (s.web_chat_id) return `web:${s.web_chat_id}`
  if (s.thread_id) return `${s.chat_id}:${s.thread_id}`
  return `${s.chat_id}`
}

function defaultProjectContext(workspace: string): string {
  const projects = projectStore.projects.filter(project => project.workspace === workspace)
  const general = projects.find(project => project.is_auto && project.name === 'General') || projects[0]
  return general ? `proj:${general.project_id}` : ''
}

function onEditWorkspaceChange() {
  editData.value.contextKey = defaultProjectContext(editData.value.workspace)
  acceptDestinationDefault.value = false
  if (!editData.value.model) editModelProvider.value = ''
}
const acceptDestinationDefault = ref(false)
const workspaceMoveNeedsDefault = computed(() =>
  editingCard.value === 'delivery' && !!schedule.value?.model
  && editData.value.workspace !== (schedule.value.workspace || projectStore.activeWorkspace),
)
async function onSystemWorkspaceChange(event: Event) {
  if (!schedule.value || systemWorkspacePending.value || editingCard.value) return
  const select = event.target as HTMLSelectElement
  const workspace = select.value
  const scheduleId = schedule.value.schedule_id
  const owner = store.reserveScheduleUpdate(scheduleId)
  if (!owner) {
    select.value = schedule.value.workspace || projectStore.activeWorkspace
    return
  }
  const changingModel = !!schedule.value.model && workspace !== schedule.value.workspace
  const revision = schedule.value.revision
  const changes: ScheduleUpdate = {
    ...(revision ? { revision } : {}),
    ...(changingModel ? { workspace, model: '', provider: '' } : { workspace }),
  }
  const source = projectStore.activeWorkspace
  const originalWorkspace = schedule.value.workspace
  const sequence = ++systemWorkspaceSequence
  const sourceSequence = workspaceSequence
  const current = () => sequence === systemWorkspaceSequence && schedule.value?.schedule_id === scheduleId
  systemWorkspacePending.value = true
  systemWorkspaceError.value = ''
  try {
    if (changingModel && !(await askConfirm(t('Clear the current model override and use the destination workspace default?')))) return
    if (!current() || workspaceSequence !== sourceSequence || projectStore.activeWorkspace !== source
      || schedule.value?.workspace !== originalWorkspace) return
    if (props.peekTarget) {
      const saved = await store.updateSchedule(scheduleId, changes, owner)
      if (saved && workspaceForSchedule(saved, projectStore.chats, projectStore.projects) !== props.peekTarget.workspace) emit('close')
      return
    }
    const switched = await projectStore.switchWorkspace(workspace, {
      transition: false,
      isCurrent: () => current() && workspaceSequence === sourceSequence
        && projectStore.activeWorkspace === source && schedule.value?.workspace === originalWorkspace,
    })
    if (!switched || !current() || projectStore.activeWorkspace !== workspace
      || schedule.value?.workspace !== originalWorkspace) return
    const switchedSequence = workspaceSequence
    await store.updateSchedule(scheduleId, changes, owner)
    if (current() && workspaceSequence === switchedSequence && projectStore.activeWorkspace === workspace) {
      await router.push(`/schedules/${scheduleId}`)
    }
  } catch (error: unknown) {
    if (current()) systemWorkspaceError.value = t('Could not confirm the routine move: {error} Check the routine before retrying; the active workspace may have changed.')
      .replace('{error}', () => error instanceof Error ? error.message : t('Please try again.'))
  } finally {
    store.releaseScheduleUpdate(scheduleId, owner)
    systemWorkspacePending.value = false
    if (current()) {
      if (select.isConnected) select.value = schedule.value?.workspace || projectStore.activeWorkspace
    }
  }
}
// A chat loop's lifetime and target are fixed when it is made: its When,
// Where it runs and Model cards are read-only. Its prompt stays editable.
const isLoop = computed(() => !!schedule.value && isOwnedLoop(schedule.value))
const canEditPrompt = computed(() => !!schedule.value && schedule.value.scope !== 'system')
const canEditSchedule = computed(() => canEditPrompt.value && !isLoop.value)
const canEditEngine = computed(() => !!schedule.value && !isLoop.value)
const canEditAdvanced = computed(() => !!schedule.value)

function ownerChatTitle(s: Schedule): string {
  const chat = projectStore.chats.find(c => c.chat_id === s.owner_chat_id)
  if (chat) return chat.title || t('Untitled chat')
  // Not in the loaded chats yet: the engine's label is the owner's title.
  return s.context_label || t('chat no longer exists')
}

const stoppingLoop = ref(false)
const stopError = ref('')

async function onStopLoop() {
  if (!schedule.value || !isLoop.value || stoppingLoop.value) return
  // Capture the loop before confirmation.
  const id = schedule.value.schedule_id
  if (!await askConfirm(t('Stop this loop? It won\'t run again.'), {
    title: t('Stop loop'),
    confirmLabel: t('Stop loop'),
  })) return
  stoppingLoop.value = true
  stopError.value = ''
  try {
    await store.deleteSchedule(id)
  } catch (error) {
    // Already gone (ended, or its chat was archived meanwhile): the loop is
    // stopped as far as the user is concerned.
    if ((error as { status?: number } | null)?.status !== 404) {
      stopError.value = t('Could not stop the loop. Try again.')
      return
    }
  } finally {
    stoppingLoop.value = false
  }
  router.push(automationsPagePath('loops'))
}

// Every card seeds the full editData from the schedule, so an unedited field
// always round-trips its current value and saving one card can't clobber another.
function editSnapshot(): string {
  return JSON.stringify([editData.value, editModelProvider.value])
}

const cardDirty = computed(() => editingCard.value !== '' && editSnapshot() !== editBaseline.value)

function startCardEdit(card: Exclude<EditCard, ''>) {
  if (!schedule.value || scheduleUpdating.value) return
  cardSaveError.value = ''
  editConflict.value = false
  editRevision.value = schedule.value.revision || undefined
  acceptDestinationDefault.value = false
  const isSystem = schedule.value.scope === 'system'
  if (isSystem) {
    if (card !== 'engine' && card !== 'advanced') return
  } else if (isLoop.value) {
    if (card !== 'content' && card !== 'advanced') return
  } else if (!canEditSchedule.value) return
  editData.value = {
    workspace: schedule.value.workspace || projectStore.activeWorkspace,
    title: schedule.value.title || '',
    description: schedule.value.description || '',
    time: schedule.value.daily_time_utc,
    prompt: schedule.value.prompt,
    command: schedule.value.command || '',
    timezone: schedule.value.timezone_name,
    frequency: schedule.value.frequency || (schedule.value.days_of_week?.length ? 'weekly' : 'daily'),
    interval_minutes: schedule.value.interval_minutes || 10,
    days_of_week: schedule.value.days_of_week ? [...schedule.value.days_of_week] : [],
    day_of_month: schedule.value.day_of_month ?? null,
    run_at_date: schedule.value.run_at_date || '',
    contextKey: contextKeyFor(schedule.value),
    model: schedule.value.model || '',
    archive_policy: schedule.value.archive_policy || 'manual',
  }
  editModelProvider.value = schedule.value.provider || ''
  editBaseline.value = editSnapshot()
  editingCard.value = card
  if (card === 'engine' && !inheritsChatModel.value && editModelWorkspaceMatches.value && !store.models) void store.fetchModels()
}

async function cancelCardEdit() {
  if (scheduleUpdating.value) return
  if (cardDirty.value && !(await askConfirm(t('Discard your unsaved changes?')))) return
  cardSaveSequence++
  cardSaveError.value = ''
  editingCard.value = ''
  editBaseline.value = ''
}

async function saveCardEdit() {
  if (!schedule.value || scheduleUpdating.value || dictating.value) return
  if (editingCard.value === 'engine' && !inheritsChatModel.value && !editModelWorkspaceMatches.value) return
  if (workspaceMoveNeedsDefault.value && !acceptDestinationDefault.value) return
  const d = editData.value
  if (editConflict.value) return
  // System routines persist only a small overlay (enabled + workspace + engine + archive).
  // Sending the full user-schedule payload would try to change title/prompt/cadence
  // which the backend deliberately ignores or rejects, and would confuse the response.
  if (schedule.value.scope === 'system') {
    const updates: ScheduleUpdate = editRevision.value ? { revision: editRevision.value } : {}
    if (editingCard.value === 'engine') {
      updates.model = d.model
      updates.provider = d.model ? (editModelProvider.value || schedule.value.provider || 'claude') : ''
    } else if (editingCard.value === 'advanced') {
      updates.archive_policy = d.archive_policy
    } else {
      return
    }
    try {
      await store.updateSchedule(schedule.value.schedule_id, updates)
      editingCard.value = ''
      editBaseline.value = ''
    } catch (error) { showCardError(error) }
    return
  }
  const updates: ScheduleUpdate = {
    ...(editRevision.value ? { revision: editRevision.value } : {}),
    workspace: d.workspace,
    title: d.title,
    description: d.description,
    time: d.frequency === 'manual' || d.frequency === 'interval' ? '' : d.time,
    prompt: d.prompt,
    ...(editingCard.value === 'content' && d.command.trim() !== (schedule.value.command || '')
      ? { command: d.command.trim() } : {}),
    timezone: d.timezone,
    frequency: d.frequency,
    interval_minutes: d.frequency === 'interval' ? d.interval_minutes : undefined,
    days_of_week: d.frequency === 'weekly' && d.days_of_week.length > 0 ? d.days_of_week : null,
    day_of_month: d.frequency === 'monthly' ? d.day_of_month : null,
    run_at_date: d.frequency === 'once' ? d.run_at_date : null,
    model: workspaceMoveNeedsDefault.value ? '' : d.model,
    provider: workspaceMoveNeedsDefault.value ? '' : d.model ? (editModelProvider.value || schedule.value.provider || 'claude') : '',
    archive_policy: d.archive_policy,
  }
  if (schedule.value.artifact_id && !d.contextKey.startsWith('artifact:')) updates.artifact_id = ''
  if (d.contextKey.startsWith('artifact:')) {
    updates.artifact_id = d.contextKey.slice(9)
  } else if (d.contextKey.startsWith('proj:')) {
    updates.web_project_id = d.contextKey.replace('proj:', '')
    updates.web_chat_id = null
    updates.chat_id = 0
    updates.thread_id = null
  } else if (d.contextKey.startsWith('web:')) {
    updates.web_chat_id = d.contextKey.replace('web:', '')
    updates.web_project_id = null
    updates.chat_id = 0
    updates.thread_id = null
  } else {
    updates.web_chat_id = null
    updates.web_project_id = null
    const parts = d.contextKey.split(':')
    updates.chat_id = parseInt(parts[0], 10)
    updates.thread_id = parts.length > 1 ? parseInt(parts[1], 10) : null
  }
  const id = schedule.value.schedule_id
  const originalWorkspace = schedule.value.workspace
  const movingWorkspace = editingCard.value === 'delivery'
    && d.workspace !== (originalWorkspace || projectStore.activeWorkspace)
  const filteredRoute = editingCard.value === 'delivery' && artifactFilter.value ? router.currentRoute.value : null
  function followSavedTarget(saved: Schedule | undefined) {
    if (!filteredRoute || router.currentRoute.value !== filteredRoute || !saved
      || saved.artifact_id === artifactFilter.value) return
    void router.replace({
      path: filteredRoute.path, hash: filteredRoute.hash,
      query: { ...filteredRoute.query, artifact_id: saved.artifact_id || undefined },
    })
  }
  if (!movingWorkspace) {
    try {
      const saved = await store.updateSchedule(id, updates)
      if (scheduleId.value !== id) return
      editingCard.value = ''
      editBaseline.value = ''
      followSavedTarget(saved)
    } catch (error) { showCardError(error) }
    return
  }
  const owner = store.reserveScheduleUpdate(id)
  if (!owner) return
  const sequence = ++cardSaveSequence
  const source = projectStore.activeWorkspace
  const sourceSequence = workspaceSequence
  const snapshot = editSnapshot()
  const acceptedDefault = acceptDestinationDefault.value
  const sameEditor = () => sequence === cardSaveSequence && schedule.value?.schedule_id === id
    && editingCard.value === 'delivery' && editSnapshot() === snapshot
    && acceptDestinationDefault.value === acceptedDefault
  const current = () => sameEditor() && schedule.value?.workspace === originalWorkspace
  cardSaveError.value = ''
  try {
    if (props.peekTarget) {
      const saved = await store.updateSchedule(id, updates, owner)
      if (sequence === cardSaveSequence && editingCard.value === 'delivery' && saved
        && (workspaceForSchedule(saved, projectStore.chats, projectStore.projects) || props.peekTarget.workspace) !== props.peekTarget.workspace) {
        editingCard.value = ''
        emit('close')
      }
      return
    }
    const switched = await projectStore.switchWorkspace(d.workspace, {
      transition: false,
      isCurrent: () => current() && workspaceSequence === sourceSequence && projectStore.activeWorkspace === source,
    })
    if (!switched || !current() || projectStore.activeWorkspace !== d.workspace
      || workspaceSequence !== sourceSequence + (source === d.workspace ? 0 : 1)) return
    const switchedSequence = workspaceSequence
    const saved = await store.updateSchedule(id, updates, owner)
    const unchangedEditor = sameEditor()
    if (sequence === cardSaveSequence && schedule.value?.schedule_id === id
      && editingCard.value === 'delivery' && updates.model === '' && updates.provider === '') {
      editData.value.model = ''
      editModelProvider.value = ''
    }
    if (unchangedEditor && workspaceSequence === switchedSequence && projectStore.activeWorkspace === d.workspace) {
      editingCard.value = ''
      editBaseline.value = ''
      followSavedTarget(saved)
    }
  } catch (error: unknown) {
    showCardError(error)
  } finally {
    store.releaseScheduleUpdate(id, owner)
  }
}

function showCardError(error: unknown) {
  editConflict.value = (error as { status?: number } | null)?.status === 409
  cardSaveError.value = editConflict.value
    ? t('This automation changed. Review the updated row, then cancel and restart the edit before saving.')
    : t('Could not save automation: {error}').replace('{error}', () => error instanceof Error ? error.message : t('Please try again.'))
}

async function onRunButtonClick() {
  const chatId = showRunning.value ? runningChatId.value : recoveryChat.value
  if (chatId) {
    if (props.peekTarget && route.params.chatId === chatId) await requestClose()
    else if (props.peekTarget || await canClose()) await router.push(`/chat/${chatId}`)
    return
  }
  if (!showRunning.value && schedule.value) void runNow(schedule.value)
}

function stopStarting(scheduleKey: string) {
  if (!startingBySchedule.value.has(scheduleKey)) return
  const next = new Set(startingBySchedule.value)
  next.delete(scheduleKey)
  startingBySchedule.value = next
}

function runBusy(s: Schedule) {
  if (isOwnedLoop(s) || s.last_status === 'running' || s.last_status === 'retrying' || s.context_available === false) return true
  return [s.web_chat_id, s.last_run_chat_id].some(id => {
    if (!id) return false
    const chat = projectStore.chatById(id)
    if (projectStore.chatIsRunning(id)) return true
    // The engine can re-home an archived or deleted fixed chat in its project.
    if (!chat || chat.archived) return id === s.web_chat_id && s.context_available !== true
    return hasAutomaticRetry(chat) || (id === s.web_chat_id && chat.local === false)
  })
}

function runBlocked(s: Schedule) {
  return startingBySchedule.value.has(s.schedule_id) || runBusy(s) || !!store.scheduleLoadError
}

async function runNow(s: Schedule) {
  if (runBlocked(s)) return
  const scheduleKey = s.schedule_id
  const source = { scheduleId: scheduleKey, workspace: s.workspace || projectStore.activeWorkspace }
  let restoreFocus: HTMLElement | null = null
  startingBySchedule.value = new Set([...startingBySchedule.value, scheduleKey])
  try {
    if (s.last_status === 'error' || s.missed_reason === 'failed') {
      const snapshot = { ...s }
      const trigger = document.activeElement
      if (!await askConfirm(t('This starts a new run with the saved prompt. It may duplicate work the previous run already completed.'), {
        title: t('Run “{title}” again?').replace('{title}', () => scheduleTitle(s)), confirmLabel: t('Run again'),
      })) {
        // The initiating button is disabled until cleanup; menu items unmount.
        restoreFocus = trigger instanceof HTMLElement && trigger.isConnected
          ? trigger : panelEl.value?.querySelector<HTMLElement>('.item-menu-trigger') ?? null
        return
      }
      // Another client may have recovered the failure while the dialog was open.
      try {
        await store.fetchSchedules()
      } catch {
        return // The schedule load error is shown with Retry.
      }
      const current = workspaceSchedules.value.find(row => row.schedule_id === scheduleKey)
      if (!current || runBusy(current) || current.revision !== snapshot.revision
        || current.last_dispatch_id !== snapshot.last_dispatch_id || current.last_dispatched_at !== snapshot.last_dispatched_at
        || current.last_run_chat_id !== snapshot.last_run_chat_id || current.last_status !== snapshot.last_status
        || current.missed_reason !== snapshot.missed_reason) {
        projectStore.pushErrorToast(t('Run not started'), t('The routine changed or is busy. Review its latest status.'), { source })
        return
      }
    }
    let result
    try {
      result = await store.runScheduleNow(scheduleKey)
    } catch (e) {
      // An interval run into a chat that is already streaming is refused
      // rather than queued behind the live turn. Say so instead of failing
      // silently, which read as "the button does nothing".
      refreshSchedules()
      projectStore.pushErrorToast(
        t('Run not started'),
        e instanceof Error && e.message
          ? e.message
          : t('The target chat has a turn in flight — try again when it finishes.'),
        { source },
      )
      return
    }
    await store.fetchSchedules().catch(() => {}) // A refresh failure does not undo a start.
    if (result.chat_id) {
      runningBySchedule.value = { ...runningBySchedule.value, [scheduleKey]: result.chat_id }
      // Refresh chats so the new chat is available for navigation
      await projectStore.fetchAll()
      projectStore.pushToast({
        chat_id: result.chat_id,
        title: t('Schedule started'),
        body: s.title || promptTitle(s.prompt),
      })
      // Keep "Running..." through the API→stream handoff.
      for (let i = 0; i < 50 && !projectStore.isChatStreaming(result.chat_id); i++) {
        await new Promise(resolve => window.setTimeout(resolve, 100))
      }
    }
  } finally {
    stopStarting(scheduleKey)
    if (restoreFocus) {
      await nextTick()
      if (!pendingConfirm.value && document.activeElement === document.body) restoreFocus.focus()
    }
  }
}

async function runAllMissed() {
  const targets = missedSchedules.value
  if (!targets.length || runningAllMissed.value) return
  runningAllMissed.value = true
  let started = 0
  let failed = 0
  let firstChatId = ''
  try {
    // Sequential, same as server catch-up — avoid flooding providers.
    for (const s of targets) {
      const scheduleKey = s.schedule_id
      const current = missedSchedules.value.find(row => row.schedule_id === scheduleKey)
      if (!current || runBlocked(current)) {
        failed += 1
        continue
      }
      startingBySchedule.value = new Set([...startingBySchedule.value, scheduleKey])
      try {
        const result = await store.runScheduleNow(scheduleKey)
        started += 1
        if (result.chat_id) {
          runningBySchedule.value = {
            ...runningBySchedule.value,
            [scheduleKey]: result.chat_id,
          }
          if (!firstChatId) firstChatId = result.chat_id
        }
      } catch {
        failed += 1
      } finally {
        stopStarting(scheduleKey)
      }
    }
    await Promise.all([store.fetchSchedules(), projectStore.fetchAll()])
    const total = started + failed
    if (started > 0) {
      projectStore.pushToast({
        chat_id: firstChatId,
        title: failed
          ? t('Started {n} of {total}').replace('{n}', String(started)).replace('{total}', String(total))
          : t(started === 1 ? 'Started 1 schedules' : 'Started {n} schedules').replace('{n}', String(started)),
        body: failed ? t(failed === 1 ? '1 failed to start' : '{n} failed to start').replace('{n}', String(failed)) : t('Missed schedules are running'),
      })
    } else {
      projectStore.pushErrorToast(
        t('Could not start missed schedules'),
        t('All run-now requests failed.'),
      )
    }
  } finally {
    runningAllMissed.value = false
  }
}

function canDelete(s: Schedule) {
  return !isOwnedLoop(s) && s.scope !== 'system' && s.removable !== false
}

const rowsById = computed(() => new Map(store.schedules.map(row => [row.schedule_id, row])))
function currentRow(s: Schedule) {
  const row = rowsById.value.get(s.schedule_id)
  return row && row.revision && row.revision === s.revision && row.enabled === s.enabled
    && !isOwnedLoop(row) && (row.scope === 'system' || row.editable !== false)
    && workspaceForSchedule(row, projectStore.chats, projectStore.projects) === projectStore.activeWorkspace
    ? row : null
}

function actionBlocked(s: Schedule) {
  return !!store.scheduleLoadError || store.updatingSchedules.has(s.schedule_id) || !currentRow(s)
}

async function onToggleEnabled(s: Schedule) {
  if (actionBlocked(s)) return
  const { schedule_id: id, enabled, revision } = s
  try {
    const saved = await store.updateSchedule(id, { enabled: !enabled, revision })
    if (!saved.revision || saved.enabled === enabled || !currentRow(saved)) return
    const savedRevision = saved.revision
    offerUndo({
      key: `automation:${projectStore.activeWorkspace}:${id}`,
      title: saved.enabled ? t('Resumed') : t('Paused'), body: scheduleTitle(s),
      undo: async () => {
        if (!currentRow(saved)) throw new Error(t('This automation changed. Review the updated automation.'))
        await store.updateSchedule(id, { enabled, revision: savedRevision })
      },
    })
  } catch (error: unknown) {
    projectStore.pushErrorToast(t('Could not update automation'), error instanceof Error ? error.message : t('Please try again.'))
  }
}

async function onDelete(s: Schedule) {
  if (!canDelete(s) || actionBlocked(s)) return
  const { schedule_id: id, revision } = s
  const detail = !!schedule.value
  const sequence = cardSaveSequence
  const source = workspaceSequence
  if (detail && (!(await canClose()) || sequence !== cardSaveSequence || source !== workspaceSequence
    || schedule.value?.schedule_id !== id)) return
  const row = currentRow(s)
  const changed = t('This automation changed. Review the updated automation, then choose Delete again to confirm.')
  if (!row || !canDelete(row) || !revision || row.revision !== revision) {
    projectStore.pushErrorToast(t('Could not delete automation'), changed)
    return
  }
  const owner = store.reserveScheduleUpdate(id)
  if (!owner) return
  const listPage = overviewLocation.value
  store.pendingScheduleDeletes.add(id)
  const release = () => {
    store.pendingScheduleDeletes.delete(id)
    store.releaseScheduleUpdate(id, owner)
  }
  offerUndo({
    key: `automation:${projectStore.activeWorkspace}:${id}`,
    title: t('Automation deleted'), body: scheduleTitle(s),
    undo: release,
    commit: async () => {
      try {
        const latest = currentRow(s)
        if (!latest || !canDelete(latest) || latest.revision !== revision) throw new Error(changed)
        await store.deleteSchedule(id, revision)
      } catch (error) {
        if ((error as { status?: number } | null)?.status === 409) throw new Error(changed)
        throw error
      } finally {
        release()
      }
    },
  })
  if (!detail) return
  if (props.peekTarget) emit('close')
  else await router.push(listPage)
}

function onCreated() {
  emit('created')
}

// Keyboard roaming for the overview's automation rows when no single
// automation is open. The sidebar owns the canonical list, so ChatLayout tries
// the sidebar first and only falls through to here if the sidebar had nothing
// focused. Links only: the webhook rows are plain `<div>`s that take no focus.
const overviewEl = ref<HTMLElement | null>(null)

function onArrow(key: string): boolean {
  const rows = Array.from(overviewEl.value?.querySelectorAll<HTMLElement>('a.ov-item') ?? [])
  const current = overviewEl.value?.querySelector<HTMLElement>('a.ov-item.router-link-active')
  return roamFocus([rows], key, 'list', () => listAnchor(rows, current))
}

// Previous / next automation (the previous / next chat chord): the rail slides
// the neighbour in before switching, like a swipe.
function selectAdjacent(direction: -1 | 1): boolean {
  // A card being edited holds a draft that moving on would discard.
  if (!titleRailOn.value || editingCard.value) return false
  return titleRailRef.value ? titleRailRef.value.slide(direction) : titleRail.step(direction)
}

async function canClose(): Promise<boolean> {
  if (scheduleUpdating.value || systemWorkspacePending.value) return false
  if (draftId.value && !(await canCloseDraft())) return false
  if (cardDirty.value && !(await askConfirm(t('Discard your unsaved changes?')))) return false
  return true
}

async function requestClose(): Promise<boolean> {
  if (!(await canClose())) return false
  emit('close')
  return true
}
defineExpose({ onArrow, selectAdjacent, requestClose, hasOpenEditor: () => !!editingCard.value })

function closeSchedule() {
  if (draftId.value && !props.peekTarget) {
    void (async () => {
      if (!(await canCloseDraft())) return
      draftSeed.value = null
      promptProposal.value = null
      await nextTick()
      await router.push('/schedules')
    })()
  } else if (props.peekTarget) {
    void requestClose()
  } else if (props.showNew) {
    emit('close')
  } else {
    router.push(overviewLocation.value)
  }
}
</script>

<style scoped src="./overviewSections.css"></style>
<style scoped src="./railMotion.css"></style>
<style scoped src="./headerFold.css"></style>

<style scoped>
.schedule-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
}

.schedule-stale,
.schedule-load-state {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin: var(--space-3) var(--space-4) 0;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--warning) 8%, var(--bg2));
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.5;
}

.schedule-load-state {
  flex: 1;
  margin: var(--space-4);
  background: var(--bg2);
}

.schedule-load-state--error {
  border-color: color-mix(in srgb, var(--error) 46%, var(--border));
}

.schedule-stale .btn-small,
.schedule-load-state .btn-small {
  flex: none;
}

.schedule-load-state p {
  margin: 0;
}

.scroll-body {
  flex: 1;
  overflow-y: auto;
  padding: var(--space-6) 0 48px;
}
.new-about { margin-top: var(--space-5); color: var(--fg2); }
.new-about summary {
  display: flex;
  align-items: center;
  min-height: 36px;
  color: var(--fg2);
  cursor: pointer;
  list-style: none;
}
.new-about summary::-webkit-details-marker { display: none; }
.new-about summary::before { content: "›"; margin-right: 8px; color: var(--fg3); transition: transform 120ms var(--ease); }
.new-about[open] summary::before { transform: rotate(90deg); }
.new-about summary:hover { color: var(--fg); }
.new-about-body p { margin: 0 0 8px; color: var(--fg3); font-size: var(--text-sm); line-height: 1.5; }

.disabled-banner {
  margin: 0 0 var(--space-5);
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  color: var(--fg2);
  font-size: var(--text-sm);
}
.system-workspace-control {
  display: grid;
  grid-template-columns: minmax(180px, 320px) 1fr;
  align-items: end;
  gap: var(--space-3);
  padding: 0 0 var(--space-4);
  margin-bottom: var(--space-4);
  border-bottom: 1px solid var(--border);
}
.context-unavailable { color: var(--warning); font-weight: 600; }
.context-help {
  display: block;
  margin-top: 4px;
  color: var(--fg3);
  font-size: var(--text-xs);
  line-height: 1.4;
}

.prompt-display, .content-form { margin-bottom: var(--space-6); }
.prompt-label {
  margin: 0;
  color: var(--fg);
  font-size: var(--text-lg);
  font-weight: 650;
  letter-spacing: -0.02em;
}
.prompt-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}
.prompt-actions { display: flex; gap: var(--space-3); }

.schedule-description {
  margin: 0 0 var(--space-4);
  overflow-wrap: anywhere;
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.5;
}

/* The prompt reads as prose, so it is set in the sans face, not as code. */
.full-prompt {
  margin: 0;
  padding: var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg2);
  color: var(--fg);
  font-size: var(--text-base);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.command-label {
  margin: var(--space-4) 0 var(--space-2);
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: 650;
}

/* The command is code: monospace, never re-wrapped into prose. */
.full-command {
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg2);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* Quiet text actions: Edit, Copy, open result. */
.text-link {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: var(--text-sm);
  text-decoration: none;
  cursor: pointer;
}
.text-link:hover { text-decoration: underline; text-underline-offset: 3px; }
@media (pointer: coarse) {
  .text-link { min-height: var(--touch); min-width: var(--touch); }
}
.form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--space-3);
}
.form-group { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; }
.form-group label { font-size: var(--text-sm); color: var(--fg2); }
.field-hint { margin: 4px 0 0; font-size: var(--text-xs); }
.field-hint--warn { color: var(--warning); }
.form-group input, .form-group select, .form-group textarea {
  box-sizing: border-box;
  max-width: 100%;
  min-height: 40px;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg);
  font-size: var(--text-base);
}
.form-group textarea { resize: vertical; font-family: var(--font); line-height: 1.55; }

.days-row { display: flex; flex-wrap: wrap; gap: var(--space-2); }

.form-actions { display: flex; gap: 8px; margin-top: 4px; }

.label-hint { color: var(--fg3); font-weight: 400; }

/* ── Routine property cards ────────────────────────────────────── */
/* auto-fit rather than a viewport media query: the panel is often narrow while
   the window is wide (sidebar open), so the cards must react to their own box. */
/* Property sections: a plain heading with a quiet Edit link, then hairline
   definition rows. They used to be four boxed cards with uppercase labels. */
.prop-cards {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}
.prop-card {
  min-width: 0;
}
.prop-card.card-editing .card-form {
  padding: var(--space-4);
  border: 1px solid color-mix(in srgb, var(--accent2) 55%, var(--border));
  border-radius: var(--radius);
  background: var(--bg-elev);
}
.prop-card-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  min-height: 28px;
}
.prop-card-name {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--fg);
  font-size: var(--text-lg);
  font-weight: 650;
  letter-spacing: -0.02em;
}
.card-edit {
  flex: none;
  min-height: 28px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}
.card-edit:hover { text-decoration: underline; text-underline-offset: 3px; }
.esc-hint { flex: none; font-size: var(--text-xs); color: var(--fg3); }
.esc-hint kbd {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  padding: 1px 4px;
  margin-right: 4px;
}

.prop-rows { margin: 0; border-top: 1px solid var(--border); }
.prop-row {
  display: flex;
  align-items: baseline;
  gap: var(--space-4);
  min-height: 44px;
  padding: var(--space-3) 0;
  line-height: 1.5;
  box-sizing: border-box;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm);
}
.prop-row dt { flex: 0 0 140px; color: var(--fg2); }
.prop-row dd {
  flex: 1;
  margin: 0;
  min-width: 0;
  color: var(--fg);
  overflow-wrap: anywhere;
}

/* System routines keep their inline workspace switcher, but inside a card it
   drops the full-width divider and side-by-side layout it uses standalone. */
.prop-card .system-workspace-control {
  grid-template-columns: 1fr;
  align-items: stretch;
  gap: var(--space-2);
  padding: var(--space-2) 0 0;
  margin: var(--space-2) 0 0;
  border-top: 1px solid var(--border);
  border-bottom: 0;
}

.card-form { display: flex; flex-direction: column; gap: var(--space-4); }
.card-form .form-group textarea { min-height: 64px; }
.content-form {
  gap: var(--space-5);
}
.content-form .prop-card-head { margin: 0; }
.content-form :is(input, textarea) { width: 100%; padding: var(--space-3); }
.content-form .label-hint { font-size: var(--text-sm); margin: 0; }
.card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  padding-top: var(--space-4);
  border-top: 1px solid var(--border);
}
.dirty-flag {
  margin-right: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-xs);
  color: var(--fg2);
}
.dirty-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
}
.card-actions .btn-primary:disabled { opacity: 0.45; cursor: not-allowed; }

@media (pointer: coarse) {
  .card-edit { min-height: var(--touch); min-width: var(--touch); }
  .form-group :is(input:not([type="checkbox"]), select, textarea) { min-height: var(--touch); font-size: max(16px, var(--text-base)); }
  .days-row label, .new-about summary { min-height: var(--touch); }
}

.hint { font-size: var(--text-xs); color: var(--fg2); margin: 0; }

@media (max-width: 640px) {
  .system-workspace-control { grid-template-columns: 1fr; }
}

/* ── Overview ─────────────────────────────────────────────────────
   The sections themselves (.ov-section, .ov-head, .ov-item and the row
   shape) live in ./overviewSections.css, which WebhookTriggers.vue pulls in
   too — see the note there. Only the overview's own container and the
   rail rules below are this panel's. */
.overview-body .page-main {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}
.field-info {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
}
.field-info summary {
  width: 20px;
  height: 20px;
  display: grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--bg);
  color: var(--fg2);
  font-size: var(--text-xs);
  font-weight: 700;
  cursor: pointer;
  line-height: 1;
  user-select: none;
}
.field-info summary::-webkit-details-marker {
  display: none;
}
.field-info[open] summary,
.field-info summary:hover {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 8%, var(--bg));
}
.field-info-panel {
  position: absolute;
  z-index: 30;
  top: calc(100% + 6px);
  left: 0;
  right: auto;
  width: min(380px, calc(100vw - 48px));
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  box-shadow: 0 12px 30px color-mix(in srgb, #000 24%, transparent);
  color: var(--fg2);
  font-size: var(--text-xs);
  line-height: 1.45;
}
.field-info-panel p {
  margin: 0;
}
.field-info-panel p + p {
  margin-top: var(--space-2);
}

/* Header actions: the run or chat action is primary; the toggle and Delete live in
   the menu on narrow panes. */
.btn-run {
  border-color: transparent;
  background: var(--accent);
  color: var(--on-accent);
  font-weight: 600;
}
.btn-run:hover:not(:disabled) { background: var(--accent-strong); }
.desktop-only { display: inline-flex; }
.item-menu-slot { display: inline-flex; }

@container chat-pane (max-width: 560px) {
  .prompt-heading { align-items: flex-start; }
  .prop-row { flex-direction: column; gap: var(--space-1); align-items: stretch; }
  .prop-row dt { flex: none; }
}

/* The title row and the ⋯ menu are ItemTitleRow and ItemHeaderMenu; the left
   cell only has to give the row the header's room. */
.header-left { display: flex; align-items: center; min-width: 0; flex: 1; }

.btn-running:not(:disabled) {
  cursor: pointer;
}
.btn-running:not(:disabled):hover {
  filter: brightness(1.08);
}

/* Pulsing dot used inline next to active runs. */
.spinner-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-left: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: ciao-pulse 1.1s ease-in-out infinite;
  vertical-align: middle;
  flex-shrink: 0;
}

@keyframes ciao-pulse {
  0%, 100% { transform: scale(0.55); opacity: 0.35; }
  50% { transform: scale(1); opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .spinner-dot { animation-duration: 2.2s; }
}
</style>
