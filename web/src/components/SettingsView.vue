<template>
  <div class="settings-pane">
    <!-- The package update's progress view. While `/api/package/update` runs
         it is the whole window; a failed run returns to the card, and a
         settled one hands over to the app-level restart notice. -->
    <UpdateProgressView v-if="packageUpdating" :version="packageStatus?.latest_version" />
    <PaneHeader :page-tag="pageTag" @open-sidebar="emit('open-sidebar')" />
    <div ref="bodyEl" class="pane-body" @scroll.passive="onBodyScroll">
      <div class="page-grid">
      <div ref="mainEl" class="page-main settings-main">

      <div v-for="(draft, index) in workspaceAdmin.removedWorkspaceDrafts.value" :key="`${draft.name}-${index}`" class="card" data-testid="removed-workspace-draft">
        <p class="section-title">{{ t('Unsaved changes for') }} {{ draft.name }}</p>
        <p class="hint" role="alert">{{ t('This workspace is no longer in the registry. These changes were not applied to the current workspace. Copy them before leaving Settings; they are kept only while Settings stays open.') }}</p>
        <label class="settings-field">
          <span class="ws-label">{{ t('Saved draft for') }} {{ draft.name }}</span>
          <textarea class="routine-input" rows="6" readonly :value="draft.content" />
        </label>
        <button type="button" class="btn-small" @click="workspaceAdmin.removedWorkspaceDrafts.value.splice(index, 1)">{{ t('Dismiss draft') }}</button>
      </div>

      <!-- HOME TAB -->
      <template v-if="currentTab === 'home'">
        <!-- Package update. The first section of General. Up to date with nothing
             in progress it is only its title and a status in the corner; every
             other state is the full card, with its copy and its controls. -->
        <div id="updates" class="card">
          <div class="settings-card-header settings-card-header--split">
            <div>
              <p class="section-title">{{ t('Updates') }}</p>
              <p v-if="!updatesCompact" class="hint">
                <template v-if="packageStatus?.mode === 'bundled_app'">
                  {{ t('Ciaobot for Mac updates this engine together with the app.') }}
                </template>
                <template v-else-if="packageStatus?.mode === 'installer'">
                  {{ t('This engine was installed by the old Ciaobot installer and no longer updates itself. Install Ciaobot for Mac to keep it up to date.') }}
                </template>
                <template v-else>
                  {{ t('Check the installed package version and upgrade this local app.') }}
                </template>
              </p>
            </div>
            <div v-if="packageStatus && !['bundled_app', 'installer'].includes(packageStatus.mode ?? '') && packageStatus.update_available" class="settings-card-header-actions">
              <!-- Disabled only while a run is in flight: opening the panel must not
                   disable the button that opened it, or focus falls to the body. -->
              <button
                ref="updateTriggerEl"
                class="btn-primary btn-small"
                @click="openUpdatePanel"
                :disabled="packageUpdating"
              >
                {{ t('Update to') }} {{ packageStatus.latest_version }}
              </button>
            </div>
            <!-- Nothing to do: the status sits in the corner as a badge. -->
            <span v-else-if="upToDate" class="badge badge--success">{{ t('Up to date') }}<template v-if="packageStatus?.current_version"> · {{ packageStatus.current_version }}</template></span>
            <!-- The first check's answer takes the badge's own corner. -->
            <SkeletonLoader v-else-if="packageLoading && !packageStatus" class="updates-status-skeleton" :label="t('Checking package status')" variant="custom">
              <span class="sk-pill" style="width: 92px"></span>
            </SkeletonLoader>
          </div>
          <!-- Inside Ciaobot for Mac the card leads with the app's own updater. -->
          <SettingsMacUpdates v-if="desktopClient" />
          <div v-if="packageStatus">
            <div v-if="packageStatus.error" class="hint hint--warn hint--spaced">
              {{ t('Update check failed:') }} {{ packageStatus.error }}
            </div>

            <div v-if="showUpdatePanel && !['bundled_app', 'installer'].includes(packageStatus.mode ?? '')" class="settings-form-panel">
              <p class="section-title">{{ t('What’s new in') }} {{ packageStatus.latest_version }}</p>
              <div v-if="changelogLoading" class="loading">{{ t('Loading changelog…') }}</div>
              <template v-else>
                <ul v-if="changelog.commits && changelog.commits.length" class="changelog-list">
                  <li v-for="c in changelog.commits" :key="c.sha || c.subject">
                    <code v-if="c.sha" class="changelog-sha">{{ c.sha }}</code>
                    <span class="changelog-subject">{{ c.subject }}</span>
                  </li>
                </ul>
                <p v-else class="hint">
                  {{ changelog.error
                      ? `${t('Could not load changelog:')} ${changelog.error}`
                      : t('No changelog details available.') }}
                </p>
                <p v-if="changelog.compare_url" class="hint hint--spaced">
                  <a :href="changelog.compare_url" target="_blank" rel="noopener">{{ t('View full diff on GitHub') }}</a>
                </p>
                <p v-if="packageStatus.source" class="hint hint--spaced">
                  <a :href="packageStatus.source" target="_blank" rel="noopener">{{ t('Release notes on GitHub') }}</a>
                </p>
              </template>
              <div class="action-row settings-actions">
                <button class="btn-primary btn-small" @click="doPackageUpdate" :disabled="packageUpdating">
                  {{ packageUpdating ? t('Updating…') : t('Update & Restart') }}
                </button>
                <button class="btn-small" @click="showUpdatePanel = false" :disabled="packageUpdating">
                  {{ t('Cancel') }}
                </button>
              </div>
            </div>
          </div>

          <div v-if="packageResult" class="action-result">{{ packageResult }}</div>
        </div>

        <SettingsLanguage />

        <div id="settings-what-can-ciaobot-do" class="card">
          <div class="settings-card-header">
            <p class="section-title">{{ t('What can Ciaobot do?') }}</p>
            <p class="hint">
              {{ t('Ask Ciaobot “What can you do?” in any chat for an answer you can follow up on.') }}
            </p>
            <a class="settings-guide-link" href="https://www.raffaelefarinaro.com/ciaobot/features.html" target="_blank" rel="noopener noreferrer">{{ t('Explore the feature guide') }}</a>
            <p class="hint">
              {{ t('Dictation, keeping this computer awake, a browser for the agent and usage tracking are left to tools you choose.') }}
            </p>
            <a class="settings-guide-link" href="https://www.raffaelefarinaro.com/ciaobot/companions.html" target="_blank" rel="noopener noreferrer">{{ t('Tools to pair with Ciaobot') }}</a>
          </div>
        </div>

        <!-- Installing is optional and the guidance is permanent in a browser: the
             Home setup reminder can be closed for good, so Settings keeps the
             steps. Ciaobot for Mac is the installed app, so it shows no card. -->
        <SettingsAppInstall v-if="!desktopClient && !iosClient" :expand-steps="route.hash === '#install-app'" />

        <!-- Notifications. -->
        <SettingsNotifications />
        <section v-if="desktopClient" id="settings-this-mac" class="card" aria-labelledby="mac-preferences-title">
          <h2 id="mac-preferences-title" class="section-title">{{ t('This Mac') }}</h2>
          <SettingsMacDevice @summary="macDeviceSummary = $event" />
          <p class="hint">{{ t('These preferences also apply in the Mac app’s menu-bar Settings.') }}</p>
        </section>

        <!-- Phones have no hardware keyboard to bind, and the sign-in switch
             belongs to the computer running the engine. -->
        <SettingsKeyboardShortcuts v-if="!phone" id="settings-keyboard-shortcuts" />

        <!-- Start at sign-in. It changes whether the engine service starts at
             the *next* sign-in, never the engine running now, and never the
             optional app window SettingsAppInstall owns. -->
        <SettingsEngineLogin v-if="!phone && (!desktopClient || (!packageLoading && packageStatus?.mode !== 'bundled_app'))" :app-managed="packageStatus?.mode === 'bundled_app'" />

        <!-- Appearance: theme, type and colours, shared by every device. Its id is
             where /settings/appearance lands (router.ts). -->
        <div id="appearance" class="card">
          <div class="settings-card-header">
            <p class="section-title">{{ t('Appearance') }}</p>
            <p class="hint">{{ t('Control the visual theme, text and type used across Ciaobot.') }}</p>
          </div>
          <div class="setting-row setting-row--inline setting-row--flush">
            <div class="routine-info">
              <span class="routine-name">{{ t('Theme') }}</span>
              <span class="routine-detail">{{ t('Choose light, dark, or match the device appearance.') }}</span>
            </div>
            <div class="settings-control">
              <SettingsRadioGroup
                :label="t('Theme')"
                :options="THEME_OPTIONS"
                :model-value="activeTheme"
                @update:model-value="setTheme"
              />
            </div>
          </div>
          <div class="setting-row setting-row--inline">
            <div class="routine-info">
              <span class="routine-name">{{ t('Font size') }}</span>
              <span class="routine-detail">{{ t('Adjust messages, code blocks, sidebars, and menus together.') }}</span>
            </div>
            <div class="settings-control">
              <div class="font-scale-row">
                <button class="btn-small" @click="adjustFontScale(-FONT_SCALE_STEP)" :disabled="fontScale <= MIN_FONT_SCALE">{{ t('Decrease') }}</button>
                <span class="font-scale-display">{{ fontScalePercent }}%</span>
                <button class="btn-small" @click="adjustFontScale(FONT_SCALE_STEP)" :disabled="fontScale >= MAX_FONT_SCALE">{{ t('Increase') }}</button>
                <button class="btn-small font-reset" @click="resetFontScale" :disabled="fontScale === DEFAULT_FONT_SCALE">{{ t('Reset') }}</button>
              </div>
            </div>
          </div>
          <SettingsAppearance />
          <p v-if="appearanceError" class="action-result" role="alert">{{ appearanceError }}</p>
        </div>

        <!-- Open source. The Ciaobot mark on the right appears only while the
             GitHub-star ask is still live (housekeeping detects it via the
             `starred` / snoozed receipt): once the user has starred or
             dismissed, the card quiets back to prose. -->
        <div id="settings-open-source" class="card open-source-card" :class="{ 'open-source-card--with-mark': showStarNudge }">
          <div class="settings-card-header">
            <p class="section-title">{{ t('Open source') }}</p>
            <p class="hint">
              {{ t('Ciaobot is an open-source project. Support and contributions are welcome: report issues, suggest features, or open a pull request on') }}
              <a href="https://github.com/raffaelefarinaro/ciaobot" target="_blank" rel="noopener">GitHub</a>{{ t('. You can browse without an account; submitting an issue or pull request requires a free GitHub account, and GitHub will prompt you to sign in or create one.') }}
            </p>
            <div v-if="showStarNudge" class="open-source-actions">
              <button
                class="btn-primary btn-small"
                :disabled="starPending"
                @click="starOnGitHub"
              >{{ starPending ? t('Starring…') : t('★ Star on GitHub') }}</button>
              <button class="btn-small" @click="dismissStarNudge">{{ t('Later') }}</button>
            </div>
          </div>
          <span v-if="showStarNudge" class="open-source-mark" aria-hidden="true"><CiaoMark /></span>
        </div>
      </template>

      <!-- DEVICES TAB: pair the iPhone app, the other ways in, and the password
           every device signs in with. SettingsDevices owns its address reads. -->
      <template v-if="currentTab === 'devices'">
        <SettingsDevices />

        <div id="password" class="card">
          <div class="settings-card-header settings-card-header--split">
            <div>
              <p class="section-title">{{ t('Password') }}</p>
              <p class="hint">
                {{ t('Every device signs in with it, the iPhone app included. Ciaobot is always password-protected; the addresses and QR codes above never include it.') }}
                <a
                  class="settings-help-link"
                  href="https://www.raffaelefarinaro.com/ciaobot/remote.html#browser"
                  target="_blank"
                  rel="noopener noreferrer"
                >{{ t('Keeping it private') }}</a>
              </p>
            </div>
          </div>
          <SettingsListSkeleton v-if="!authSettings" :label="t('Loading access settings')" variant="fields" :count="2" />
          <template v-else>
            <div class="settings-form-panel">
              <label v-if="!authSettings.on_host" class="settings-field">
                <span class="ws-label">{{ t('Current password') }}</span>
                <input
                  id="auth-current-password"
                  v-model="authCurrentPassword"
                  type="password"
                  class="routine-input"
                  autocomplete="current-password"
                  :aria-invalid="authCurrentPasswordError ? 'true' : undefined"
                  :aria-describedby="authCurrentPasswordError ? 'auth-current-password-error' : undefined"
                  :disabled="authSettingsSaving"
                />
                <span v-if="authCurrentPasswordError" id="auth-current-password-error" class="hint hint--warn" role="alert">{{ authCurrentPasswordError }}</span>
              </label>
              <p v-if="authSettings.on_host" class="hint">{{ t('You\'re on the computer running Ciaobot, so you don\'t need the current password here.') }}</p>
              <label class="settings-field">
                <span class="ws-label">{{ t('New password') }}</span>
                <input
                  v-model="authNewPassword"
                  type="password"
                  class="routine-input"
                  placeholder="at least 4 characters"
                  autocomplete="new-password"
                  :disabled="authSettingsSaving"
                />
              </label>
              <div class="action-row settings-actions">
                <button
                  class="btn-primary btn-small"
                  @click="saveAuthSettings"
                  :disabled="authSettingsSaving || !canSaveAuthSettings"
                >
                  {{ authSettingsSaving ? t('Saving…') : t('Save password') }}
                </button>
              </div>
            </div>
            <div v-if="authSettingsResult" class="action-result" :class="{ 'action-result--error': authSettingsError }">
              {{ authSettingsError ? authSettingsResult : t(authSettingsResult) }}
            </div>
          </template>
        </div>
      </template>


      <!-- ADVANCED TAB -->
      <template v-if="currentTab === 'advanced'">
        <!-- Actions. This card is about the Ciaobot *program*: the checkout it
             runs from, and whether it is up to date. It shares a repository and
             a serialization with the memory backup below, but never the
             meaning, so the two never share a label: this one is an explicit,
             bidirectional hand-off of the program, the other is an unattended
             one-way copy of the memory. -->
        <div id="restart-host" class="card">
          <div class="settings-card-header settings-card-header--split">
            <div>
              <p class="section-title">{{ t('This host') }}</p>
              <p v-if="canSyncProgram" class="hint">
                {{ t('The Ciaobot program on this computer: send pending changes to its repository, or restart to update it. Your memory and notes are backed up separately, below.') }}
              </p>
              <p v-else class="hint">
                {{ t('Restart the engine to reload the Ciaobot program on this computer. Updates come with Ciaobot for Mac on macOS; on Linux, see docs/LINUX.md. Your memory and notes are backed up separately, below.') }}
              </p>
            </div>
            <div class="settings-card-header-actions">
              <button
                v-if="canSyncProgram"
                class="btn-secondary btn-small"
                @click="() => localStatus?.git_repo ? localHandback() : doSnapshot()"
                :disabled="!!actionPending"
                :title="localStatus?.git_repo
                  ? t('Send pending changes in the Ciaobot program checkout to its repository, and pull what is there')
                  : t('Save a local snapshot of the Ciaobot program checkout, with no remote configured')"
              >
                {{ actionPending === 'snapshot' ? (localStatus?.git_repo ? t('Syncing...') : t('Snapshotting...')) : (localStatus?.git_repo ? t('Sync with Remote') : t('Git Snapshot')) }}
              </button>
              <button class="btn-caution btn-small" @click="() => doDeploy()" :disabled="!!actionPending" :title="localStatus?.restart_only ? t('Wait for active chats, then restart the installed server') : t('Pull latest, reinstall deps, rebuild the frontend, and restart with the latest code')">
                {{ actionPending === 'deploy' ? t('Restarting...') : t('Restart') }}
              </button>
            </div>
          </div>
          <div v-if="actionResult" class="action-result" :class="{ 'action-result--error': hasDeployError }">{{ actionResult }}</div>
          <div v-if="hasDeployError" class="deploy-steps">
            <div v-for="step in deploySteps.filter(s => !s.ok)" :key="step.step" class="deploy-step fail">
              <span class="step-icon">&#10007;</span>
              <div style="flex: 1; min-width: 0;">
                <strong>{{ step.step }} {{ t('failed') }}</strong>
                <pre v-if="step.output" class="deploy-step-error-output">{{ step.output }}</pre>
              </div>
            </div>
            <div class="action-row action-row--spaced action-row--compact">
              <button class="btn-primary btn-small" @click="fixDeployErrorInChat">
                {{ t('Fix in Chat') }}
              </button>
            </div>
          </div>
        </div>

        <SettingsVoiceModels />

        <!-- Ciaobot folder. Its id is the stable public anchor the TOC and the
             onboarding Location link use. -->
        <div v-if="routines && routines.workspace_context" id="settings-ciaobot-folder" class="card">
          <div class="settings-card-header">
            <p class="section-title">{{ t('Ciaobot folder') }}</p>
            <p class="hint">
              {{ t('The folder Ciaobot runs from: routines, skills, scripts, runtime state and the') }} <code>.env</code> {{ t('file. Chat workspaces (the sidebar switcher) are managed in Settings, Workspace.') }}
            </p>
          </div>
          <code class="workspace-root-path">{{ routines.workspace_context.workspace_root }}</code>
          <p v-if="workspaceMove?.cloud_sync_warning" class="hint hint--warn workspace-cloud-warning" role="note">
            {{ workspaceMove.cloud_sync_warning }}
          </p>
          <p v-if="workspaceMoveOutcome" class="hint workspace-move-outcome" :class="{ 'workspace-move-outcome--error': workspaceMoveOutcome.error }">
            {{ workspaceMoveOutcome.text }}
          </p>
          <p v-if="workspaceMove?.admin_only" class="hint">
            {{ t('On Linux the administrator moves it: run') }}
            <code>sudo /opt/ciaobot/venv/bin/ciao workspace-move &lt;new folder&gt; --apply</code>
            {{ t('on the server.') }}
          </p>
          <div v-else-if="workspaceMove?.local" class="workspace-move-row">
            <button class="btn-small" type="button" @click="workspaceMoveOpen = true">{{ t('Move…') }}</button>
          </div>
          <p v-else-if="workspaceMove" class="hint">
            {{ t('To move it, open Settings on the computer running Ciaobot, or run') }}
            <code>ciao workspace-move &lt;new folder&gt;</code> {{ t('there.') }}
          </p>
          <WorkspaceMoveDialog
            v-if="workspaceMove?.local && !workspaceMove.admin_only"
            :open="workspaceMoveOpen"
            :workspace-root="workspaceMove.workspace_root"
            @close="workspaceMoveOpen = false"
            @started="onWorkspaceMoveStarted"
          />
        </div>

        <!-- Developer switches: server settings that used to live in the workspace .env. -->
        <SettingsServer
          :routines="routines"
          :routines-saving="routinesSaving"
          :save-routines="saveRoutines"
        />
      </template>

      <!-- PROVIDERS TAB: chat providers. The old models tab was renamed;
           /settings/models redirects here (router.ts). -->
      <template v-if="currentTab === 'providers'">
        <!-- Chat providers -->
        <SettingsProvidersSkeleton v-if="!providerKeysLoaded" />
        <template v-else-if="providerKeysError">
          <div class="card"><p class="hint hint--warn">{{ providerKeysError }}</p><button type="button" class="set-link" @click="fetchProviderKeys">{{ t('Retry') }}</button></div>
        </template>
        <template v-else-if="providerKeys">
          <div id="chat-providers" ref="chatProvidersCard" class="card" role="region" aria-labelledby="chat-providers-title" tabindex="-1">
            <div class="settings-card-header">
              <div>
                <p id="chat-providers-title" class="section-title">{{ t('Chat providers') }}</p>
                <p class="hint">
                  {{ t('Each provider CLI manages its own login and credentials. The defaults below apply to new chats; any chat can override them from the picker. Session insights is the model that reads chats into memory and names them. On Automatic it is the chat\'s own model: a closed project uses its last-active chat, and a task resolution or a project closed with no chats uses the workspace\'s default model.') }}
                  <a
                    class="settings-help-link"
                    href="https://www.raffaelefarinaro.com/ciaobot/models.html"
                    target="_blank"
                    rel="noopener noreferrer"
                  >{{ t('How models and providers work') }}</a>
                </p>
              </div>
            </div>

            <p v-if="workspaceModelsError" class="hint hint--warn" role="alert">{{ workspaceModelsError }}</p>
            <button v-if="workspaceModelsError" type="button" class="set-link" @click="fetchWorkspaceModels()">{{ t('Retry model options') }}</button>
            <p v-if="providerKeys.connections" id="provider-verify-note" class="hint hint--compact provider-verify-note">
              {{ t('Disable a CLI to skip its status and model checks across all workspaces. Its login is kept. Verify re-reads an enabled CLI\'s status and models without testing upstream credentials.') }}
            </p>
            <div v-if="providerKeys.connections" class="provider-connections set-list">
              <CollapsibleRoot
                v-for="(conn, connKey) in providerKeys.connections"
                :key="connKey"
                as="div"
                class="credential-row set-row"
                :unmount-on-hide="false"
              >
                <div class="set-row-head provider-row-head">
                  <div class="routine-info set-row-main">
                    <span class="routine-name set-row-title">{{ conn.label || connKey }}</span>
                    <p class="set-row-sub provider-connection-detail">
                      <span v-if="conn.version">{{ conn.version }}</span>
                      <span v-if="connKey === 'claude' && conn.auth === 'oauth'">OAuth</span>
                      <span v-if="connKey === 'claude' && conn.auth === 'oauth' && conn.account">{{ conn.account }}</span>
                      <span v-if="connKey === 'agy' && conn.state === 'failed'">
                        {{ conn.detail }}
                        <code v-if="conn.auth === 'unsupported_version'">{{ conn.command }}</code>
                      </span>
                      <span v-else-if="connKey !== 'opencode' && !conn.version && conn.detail">{{ conn.detail }}</span>
                    </p>
                  </div>
                  <div class="set-row-actions provider-connection-actions">
                    <ProviderStateBadge :conn-key="String(connKey)" :state="conn.state" />
                    <button
                      type="button"
                      class="set-link set-link--quiet provider-action"
                      :aria-label="`${conn.state === 'disabled' ? t('Enable') : t('Disable')} ${conn.label || connKey}`"
                      :disabled="!!providerConnectionPending"
                      @click="providerConnectionAction(String(connKey), conn.state === 'disabled' ? 'enable' : 'disable')"
                    >{{ conn.state === 'disabled' ? t('Enable') : t('Disable') }}</button>
                    <button
                      v-if="conn.state !== 'disabled'"
                      type="button"
                      class="set-link set-link--quiet provider-action"
                      aria-describedby="provider-verify-note"
                      :disabled="providerConnectionPending === connKey"
                      @click="providerConnectionAction(String(connKey), 'verify')"
                    >{{ t('Verify') }}</button>
                    <!-- Not for a missing CLI: its payload command is the install line, not a sign-in. -->
                    <CollapsibleTrigger
                      v-if="conn.state !== 'disabled' && connKey !== 'opencode' && !isMissingInstall(conn.state) && conn.command && conn.auth !== 'unsupported_version'"
                      class="set-link set-link--quiet provider-action provider-disclosure"
                      :aria-label="`${conn.ok ? t('Reconnect') : t('Connect')} ${conn.label || connKey}`"
                    >{{ conn.ok ? t('Reconnect') : t('Connect') }}</CollapsibleTrigger>
                    <DropdownMenuRoot
                      v-if="conn.ok && connKey !== 'agy'"
                      :open="settingsMenu === `provider:${connKey}`"
                      :modal="false"
                      @update:open="setSettingsMenu(`provider:${connKey}`, $event)"
                    >
                      <DropdownMenuTrigger as-child>
                        <button
                          type="button"
                          class="set-menu-btn provider-overflow"
                          :aria-label="t('More actions for {name}').replace('{name}', () => conn.label || String(connKey))"
                          :disabled="providerConnectionPending === connKey"
                        >
                          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                            <circle cx="3" cy="8" r="1.25" />
                            <circle cx="8" cy="8" r="1.25" />
                            <circle cx="13" cy="8" r="1.25" />
                          </svg>
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent as-child align="end" :side-offset="4" :collision-padding="8">
                        <div class="settings-menu" @keydown.esc="closeSettingsMenuOnEscape">
                          <DropdownMenuItem as-child @select="providerConnectionAction(String(connKey), 'logout')">
                            <button type="button" class="settings-menu-item settings-menu-item--danger">{{ t('Log out') }}</button>
                          </DropdownMenuItem>
                        </div>
                      </DropdownMenuContent>
                    </DropdownMenuRoot>
                  </div>
                </div>
                <template v-if="conn.state !== 'disabled'">
                <ProviderInstallBlock :conn-key="String(connKey)" :conn="conn" />
                <p v-if="!isMissingInstall(conn.state) && conn.path_command" class="set-row-sub">
                  {{ t('Your terminal cannot find this CLI yet — put it on your PATH with') }}
                  <code>{{ conn.path_command }}</code>
                </p>
                <!-- Full width, after the head: inside .set-row-main it shares a line with Connected / Verify and clips at phone width. -->
                <div v-if="conn.release_check?.state === 'below_tested'" class="set-row-sub provider-release-check">
                  <p class="provider-release-note"><strong>{{ t('Update available.') }}</strong> {{ t('This Ciaobot release was tested with') }} {{ conn.label || connKey }} {{ conn.release_check.tested }}.</p>
                  <code class="provider-release-command">{{ conn.release_check.command }}</code>
                  <div class="provider-release-actions">
                    <ProviderUpdateButton
                      v-if="conn.release_check.command && conn.release_check.terminal_action === `${connKey}-update`"
                      :provider="String(connKey)"
                      :disabled="!!providerConnectionPending"
                      @recheck="fetchProviderKeys()"
                    />
                    <button
                      type="button"
                      class="btn-small btn-chip"
                      @click="providerCommandCopy.copy(String(connKey), conn.release_check.command || '')"
                    >{{ providerCommandCopy.stateOf(String(connKey)) === 'copied' ? t('Copied') : t('Copy') }}</button>
                    <span v-if="providerCommandCopy.stateOf(String(connKey)) === 'failed'" class="provider-release-failed" role="status">{{ t('Copy failed; select the command above.') }}</span>
                  </div>
                </div>
                <p v-else-if="conn.release_check?.state === 'current'" class="set-row-sub">{{ t('Tested with') }} {{ conn.release_check.tested }}</p>
                <ProviderInventory v-if="connKey === 'opencode'" :inventory="conn.credential_inventory" :command="conn.command" :workspace="projectStore.activeWorkspace" />
                <CollapsibleContent v-if="connKey !== 'opencode' && !isMissingInstall(conn.state)">
                  <ProviderSignInGuidance :command="conn.command" :context="conn.label || String(connKey)" :workspace="projectStore.activeWorkspace" />
                </CollapsibleContent>
                <div v-if="getProviderSection(String(connKey))" class="provider-inline-defaults">
                  <div class="set-subrow">
                    <span :id="`default-model-label-${connKey}`" class="ws-label set-subrow-label">{{ t('Default model') }}</span>
                    <div class="set-subrow-control">
                      <ModelSelector
                        v-if="getProviderSection(String(connKey))?.configurable"
                        :model-value="providerDefaultModelSelectorValue(String(connKey) as AliasProviderKey)"
                        :sections="providerDefaultModelSectionsFor(String(connKey) as AliasProviderKey)"
                        :labelled-by="`default-model-label-${connKey}`"
                        :disabled="routinesSaving || !getProviderSection(String(connKey))?.available"
                        @update:model-value="saveProviderDefaultModel(String(connKey) as AliasProviderKey, $event)"
                      />
                      <span v-else class="hint hint--compact">{{ t('Automatic —') }} {{ (conn.label || connKey) }} {{ t('picks its own default.') }}</span>
                    </div>
                  </div>
                  <div class="set-subrow">
                    <span
                      :id="`insights-model-label-${connKey}`"
                      class="ws-label set-subrow-label"
                      :title="t('Reads archived chats, closed projects and task resolutions into memory, names new chats, and checks schedule results for this provider. Automatic uses the chat\'s own model; Claude schedule checks use Haiku.')"
                    >{{ t('Session insights') }}</span>
                    <div class="set-subrow-control">
                      <ModelSelector
                        v-if="getProviderSection(String(connKey))?.configurable"
                        :model-value="providerInsightsModelSelectorValue(String(connKey) as AliasProviderKey)"
                        :sections="providerInsightsModelSectionsFor(String(connKey) as AliasProviderKey)"
                        :labelled-by="`insights-model-label-${connKey}`"
                        :disabled="routinesSaving || !getProviderSection(String(connKey))?.available"
                        @update:model-value="saveProviderInsightsModel(String(connKey) as AliasProviderKey, $event)"
                      />
                      <span v-else class="hint hint--compact">{{ t('Automatic — same as the chat model.') }}</span>
                    </div>
                  </div>
                  <label class="set-subrow">
                    <span class="ws-label set-subrow-label">{{ t('Permission mode') }}</span>
                    <select
                      class="routine-select set-subrow-control"
                      :value="providerDefaultModeValue(String(connKey) as AliasProviderKey)"
                      :disabled="routinesSaving || !getProviderSection(String(connKey))?.available"
                      @change="saveProviderDefaultMode(String(connKey) as AliasProviderKey, ($event.target as HTMLSelectElement).value)"
                    >
                      <option v-for="option in PROVIDER_MODE_OPTIONS" :key="option.value" :value="option.value">
                        {{ option.label }}
                      </option>
                    </select>
                  </label>
                  <p class="hint hint--compact set-subrow-hint" data-testid="permission-note">
                    {{ BYPASS_NOTE }}
                    <a
                      v-if="permissionDocsFor(String(connKey))"
                      :href="permissionDocsFor(String(connKey))!.href"
                      target="_blank"
                      rel="noopener"
                    >{{ permissionDocsFor(String(connKey))!.label }}</a>
                  </p>
                  <div class="set-subrow">
                    <span :id="`thinking-label-${connKey}`" class="ws-label set-subrow-label">{{ t('Default thinking') }}</span>
                    <div class="set-subrow-control">
                      <!-- A short closed set reads best as a segmented control; a
                           long provider list falls back to a select. -->
                      <div
                        v-if="!workspaceModels"
                        class="hint hint--compact"
                      >{{ workspaceModelsError ? t('Effort options unavailable.') : t('Loading effort options…') }}</div>
                      <div
                        v-else-if="providerThinkingOptions(String(connKey) as AliasProviderKey).length <= 5"
                        class="set-seg"
                        role="radiogroup"
                        :aria-labelledby="`thinking-label-${connKey}`"
                      >
                        <button
                          v-for="option in providerThinkingOptions(String(connKey) as AliasProviderKey)"
                          :key="option.value"
                          type="button"
                          role="radio"
                          :aria-checked="providerDefaultThinkingValue(String(connKey) as AliasProviderKey) === option.value"
                          :disabled="routinesSaving || !getProviderSection(String(connKey))?.available"
                          @click="saveProviderDefaultThinking(String(connKey) as AliasProviderKey, option.value)"
                        >{{ thinkingOptionLabel(option) }}</button>
                      </div>
                      <select
                        v-else
                        class="routine-select"
                        :aria-labelledby="`thinking-label-${connKey}`"
                        :value="providerDefaultThinkingValue(String(connKey) as AliasProviderKey)"
                        :disabled="routinesSaving || !getProviderSection(String(connKey))?.available"
                        @change="saveProviderDefaultThinking(String(connKey) as AliasProviderKey, ($event.target as HTMLSelectElement).value)"
                      >
                        <option
                          v-for="option in providerThinkingOptions(String(connKey) as AliasProviderKey)"
                          :key="option.value"
                          :value="option.value"
                        >
                          {{ option.label }}
                        </option>
                      </select>
                    </div>
                  </div>
                </div>
                <!-- What the CLI brings on its own. Long chip lists, so they sit
                     behind a disclosure, collapsed by default. -->
                <details v-if="conn.auth !== 'not_installed'" class="provider-brings">
                  <summary>
                    {{ t('What this CLI brings (') }}{{ providerBringsCounts(conn) }})
                  </summary>
                    <!-- Platform System Skills -->
                    <div class="ws-connectors-header" style="margin-top: 10px;">
                      <span class="ws-label">{{ t('Platform System Skills & Plugins (') }}{{ (conn.skills && conn.skills.length) ? conn.skills.length : 0 }})</span>
                    </div>
                    <div class="workspace-connector-pills">
                      <template v-if="conn.skills && conn.skills.length">
                        <span v-for="skill in conn.skills" :key="skill" class="connector-pill connector-pill--enabled" :title="`${t('Installed CLI plugin/skill:')} ${skill}`">
                          <span class="pill-dot"></span> {{ skill }}
                        </span>
                      </template>
                      <template v-else>
                        <span class="hint hint--compact">
                          {{ !conn.ok ? t('Connect to discover') : conn.skills ? t('None reported by this CLI') : t('Could not read this list. Press Verify to try again.') }}
                        </span>
                      </template>
                    </div>

                    <!-- Skills the CLI ships itself, not installed by the user. Only providers that
                         report them (OpenCode) get the block; the Claude CLI reports none. -->
                    <template v-if="conn.bundled_skills !== undefined">
                      <div class="ws-connectors-header" style="margin-top: 10px;">
                        <span class="ws-label">{{ t('Built into') }} {{ conn.label || connKey }} ({{ conn.bundled_skills.length }})</span>
                      </div>
                      <div class="workspace-connector-pills">
                        <template v-if="conn.bundled_skills.length">
                          <span v-for="skill in conn.bundled_skills" :key="skill" class="connector-pill connector-pill--enabled" :title="`${t('Ships with {provider}:').replace('{provider}', () => conn.label || String(connKey))} ${skill}`">
                            <span class="pill-dot"></span> {{ skill }}
                          </span>
                        </template>
                        <span v-else class="hint hint--compact">
                          {{ !conn.ok ? t('Connect to discover') : t('None reported by this CLI') }}
                        </span>
                      </div>
                    </template>
                </details>
                <details
                  v-if="connKey === 'claude' && workspaceAdmin.activeWorkspaceForm.value && projectStore.claudeTrimOptions.length"
                  id="settings-claude-context-trimming"
                  class="provider-advanced"
                >
                  <summary>{{ t('Advanced') }} · {{ t('Claude context trimming') }}</summary>
                  <SettingsClaudeTrim />
                </details>
                </template>
              </CollapsibleRoot>
              <ProviderInventory v-if="!providerKeys.connections.opencode" :workspace="projectStore.activeWorkspace" />
            </div>
            <ProviderInventory v-else :workspace="projectStore.activeWorkspace" />
            <button
              v-if="!providerKeys.connections?.opencode"
              type="button"
              class="set-link"
              :disabled="!!providerConnectionPending"
              @click="providerConnectionAction('opencode', 'verify')"
            >{{ t('Refresh after sign-in') }}</button>
            <div v-if="providerConnectionResult" class="action-result" role="status">{{ providerConnectionResult }}</div>
          </div>
        </template>

        <div v-if="routinesError" class="card">
          <p class="hint hint--warn" role="alert">{{ routinesError }}</p>
          <button type="button" class="set-link" @click="fetchRoutines">{{ t('Retry model settings') }}</button>
        </div>
        <div v-if="workspaceAdmin.workspacesError.value" class="card">
          <p class="hint hint--warn" role="alert">{{ workspaceAdmin.workspacesError.value }}</p>
          <button type="button" class="btn-small" data-testid="retry-provider-workspaces" @click="retryWorkspaceList">{{ t('Retry workspaces') }}</button>
        </div>
      </template>

      <!-- The active workspace first, then the registry of every workspace. -->
      <template v-if="currentTab === 'workspace'">
        <SettingsWorkspaceOverview />
        <section id="workspace-health" tabindex="-1" class="card" aria-labelledby="workspace-health-title">
          <div class="settings-card-header settings-card-header--split">
            <div>
              <h2 id="workspace-health-title" class="section-title">{{ t('Workspace health') }}</h2>
              <p class="hint">{{ t('Checks discovery files, vault writability, and generated asset links across this engine’s workspaces.') }}</p>
            </div>
            <span class="badge" :class="healthBadgeClass(housekeeping.healthReport.status === 'ready' ? workspaceHealth?.status || '' : '')">
              {{ workspaceHealthLabel }}
            </span>
          </div>
          <SettingsListSkeleton v-if="housekeeping.healthReport.status === 'checking'" :label="t('Scanning workspace health')" variant="health" :count="3" />
          <div v-if="housekeeping.healthReport.error" class="action-row">
            <p class="hint hint--warn" role="status">{{ housekeeping.healthReport.error }}</p>
            <button type="button" class="btn-small" @click="housekeeping.refreshHealth()">{{ t('Check again') }}</button>
          </div>
          <div v-if="workspaceHealth && prioritizedHealthChecks.length" class="health-list">
            <div
              v-for="check in prioritizedHealthChecks"
              :key="check.id"
              class="health-row"
              :class="`health-row--${check.status}`"
            >
              <span class="health-dot" aria-hidden="true"></span>
              <div class="health-main">
                <div class="health-title-row">
                  <span class="health-title">{{ check.title }}</span>
                  <span v-if="check.path" class="health-path">{{ check.path }}</span>
                </div>
                <p class="hint hint--compact">{{ check.detail }}</p>
                <p v-if="check.action" class="hint hint--compact hint--warn">{{ check.action }}</p>
              </div>
            </div>
            <div v-if="workspaceHealth.status !== 'ok'" class="action-row action-row--spaced">
              <button
                id="workspace-health-fix"
                class="btn-primary btn-small"
                :disabled="housekeeping.healthFixing"
                @click="housekeeping.fixHealth()"
              >{{ housekeeping.healthFixing ? t('Fixing…') : t('Fix issues') }}</button>
              <span v-if="housekeeping.healthFixError" class="hint hint--warn" role="alert">{{ housekeeping.healthFixError }}</span>
            </div>
          </div>
        </section>
        <SettingsMemoryBackup id="settings-memory-backup" @open-chat="openBackupSetupChat" />
        <p v-if="workspaceLinkStatus" class="hint hint--warn workspace-link-status" role="status">{{ workspaceLinkStatus }}</p>
        <SettingsAllWorkspaces />
      </template>

      <!-- EXTENSIONS TAB: what the agent can use in this workspace, one section
           per kind. Each section's id is its anchor; /settings/skills and the
           other old per-kind addresses redirect to it (router.ts). -->
      <template v-if="currentTab === 'extensions'">
        <nav class="extensions-jump" :aria-label="t('Extensions on this page')">
          <a
            v-for="section in extensionJump"
            :key="section.id"
            class="extensions-jump-link"
            :href="`#${section.id}`"
            :aria-current="activeTocId === section.id ? 'location' : undefined"
            @click.prevent="openExtensionSection(section.id)"
          >{{ section.label }}<span v-if="section.count !== null" class="extensions-jump-count">{{ section.count }}</span></a>
        </nav>

        <div id="skills" class="card">
          <div class="settings-card-header settings-card-header--split">
            <div>
              <p class="section-title">{{ t('Skills') }}</p>
              <p class="hint">
                {{ t('These are the skills of the') }} <strong>{{ assetWorkspaceLabel }}</strong> {{ t('workspace, saved in its own') }} <code>skills/</code> {{ t('folder or included with the app. Ask for one in chat, or invoke it by name with') }} <code>/name</code> {{ t('when your provider supports skill commands. Workspace git sync carries your own skills to other machines.') }}
              </p>
              <p class="hint">{{ t('Skills installed directly in Claude Code or opencode can also be used in chats run by that provider, even if they are not listed here.') }} <a class="settings-help-link" href="https://www.raffaelefarinaro.com/ciaobot/builtin.html#skills" target="_blank" rel="noopener noreferrer">{{ t('How skills work') }}</a> <HostTerminalButton action="skills-update" :label="t('Update skills in Terminal')" /></p>
            </div>
            <div class="settings-card-header-actions">
              <button class="set-link set-link--quiet" type="button" @click="createSkillViaChat">{{ t('Ask Ciao to write one') }}</button>
              <button class="btn-small" type="button" :aria-expanded="showAddSkill" @click="toggleAddSkill">
                {{ showAddSkill ? t('Cancel') : t('New skill') }}
              </button>
            </div>
          </div>

          <!-- Add Skill Form: folder note + zip upload -->
          <div v-if="showAddSkill" class="settings-form-panel">
            <div class="skill-add-note" style="margin-bottom: 12px;">
              <p class="ws-label">{{ t('Add a skill') }}</p>
              <p class="hint hint--compact">
                {{ t('Place a folder') }} <code>skills/&lt;name&gt;/SKILL.md</code> {{ t('in the workspace, then run') }} <code>ciao sync-skills</code>{{ t('. Or upload a zip containing exactly one top-level folder with') }} <code>SKILL.md</code>{{ t('. Validated before extract.') }}
              </p>
            </div>
            <div class="settings-field-grid">
              <div class="settings-field settings-field--wide">
                <span class="ws-label">{{ t('Upload zip') }}</span>
                <p class="hint hint--compact">{{ t('Single zip with one top-level folder containing') }} <code>SKILL.md</code>{{ t('. Frontmatter') }} <code>name</code> {{ t('must match folder. Over 15 KB imports with a warning — that file loads into context on every trigger.') }}</p>
                <input
                  ref="skillZipInput"
                  type="file"
                  accept=".zip"
                  style="display: none;"
                  @change="onSkillZipSelected"
                  :disabled="addingSkill"
                />
                <button class="btn-small" @click="triggerSkillZipPicker" :disabled="addingSkill">
                  {{ addingSkill ? t('Uploading…') : t('Choose zip') }}
                </button>
                <span v-if="skillZipFileName" class="hint hint--compact" style="margin-left: 8px;">{{ skillZipFileName }}</span>
              </div>
            </div>
            <div class="action-row settings-actions">
              <button class="btn-primary btn-small" @click="uploadSkillZip" :disabled="addingSkill || !skillZipFile">
                {{ addingSkill ? t('Uploading…') : t('Upload zip') }}
              </button>
            </div>
            <ul class="check" style="margin-top: 8px; padding-left: 16px; font-size: 12px; color: var(--fg3);">
              <li>{{ t('Validation: zip-slip, one') }} <code>SKILL.md</code>{{ t(', frontmatter') }} <code>name/description</code> {{ t('(15 KB is a budget, not a gate)') }}</li>
              <li>{{ t('Discoverable immediately:') }} <code>.claude/skills</code> {{ t('symlink') }}</li>
              <li>{{ t('Sync between operators = workspace git (no npx)') }}</li>
            </ul>
            <div v-if="addSkillResult" class="action-result" :class="{ '--error': addSkillError }" role="alert">{{ addSkillResult }}</div>
          </div>

          <SettingsListSkeleton v-if="!skillsLoaded" :label="t('Loading skills')" variant="skills" :count="4" />
          <template v-else-if="skillsError">
            <p class="hint hint--warn">{{ skillsError }}</p>
          </template>
          <template v-else>
            <!-- Custom Skills Section -->
            <div class="skill-section">
              <p class="subsection-title subsection-title--spaced">{{ t('Custom skills') }}</p>
              <p v-if="!customSkills.length" class="set-empty">
                <strong>{{ t('No custom skills yet.') }}</strong>
                {{ t('A skill teaches Ciao a repeatable task, such as a review checklist or a report format.') }}
                <button class="set-link" type="button" @click="createSkillViaChat">{{ t('Ask Ciao to write one') }}</button>
              </p>
              <div v-else class="skill-list skill-list--section">
                <div
                  v-for="skill in customSkills"
                  :key="skill.name"
                  class="skill-row"
                  :class="{ expanded: isSkillExpanded(skill.name) }"
                  @click="toggleSkill(skill.name)"
                >
                  <div class="skill-main">
                    <div class="skill-title-row">
                      <span class="skill-chevron">{{ isSkillExpanded(skill.name) ? '&#9662;' : '&#9656;' }}</span>
                      <span class="skill-name">{{ skill.name }}</span>
                      <span class="skill-badges"><span class="set-tag set-tag--custom">{{ t('Custom') }}</span></span>
                    </div>
                    <p v-if="skill.description" class="skill-description">{{ skill.description }}</p>
                    <div v-if="isSkillExpanded(skill.name)" class="skill-detail">
                      <p v-if="skill.path" class="skill-meta">
                        <span class="skill-meta-label">{{ t('Path') }}</span>
                        <button class="inline-path-button" @click.stop="openAssetPath(skill.path)">{{ skill.path }}</button>
                      </p>
                      <pre v-if="skill.content" class="asset-code-preview"><code>{{ skill.content }}</code></pre>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- Stock Skills Section -->
            <div class="skill-section skill-section--spaced">
              <p class="subsection-title subsection-title--spaced">{{ t('Built-in skills') }}</p>
              <p v-if="!stockSkills.length" class="set-empty">
                <strong>{{ t('No built-in skills installed.') }}</strong>
                {{ t('They come with the app and are restored by') }} <code>ciao sync-skills</code>.
              </p>
              <div v-else class="skill-list skill-list--section">
                <div
                  v-for="skill in stockSkills"
                  :key="skill.name"
                  class="skill-row"
                  :class="{ expanded: isSkillExpanded(skill.name) }"
                  @click="toggleSkill(skill.name)"
                >
                  <div class="skill-main">
                    <div class="skill-title-row">
                      <span class="skill-chevron">{{ isSkillExpanded(skill.name) ? '&#9662;' : '&#9656;' }}</span>
                      <span class="skill-name">{{ skill.name }}</span>
                      <span class="skill-badges"><span class="set-tag">{{ t('Built in') }}</span></span>
                    </div>
                    <p v-if="skill.description" class="skill-description">{{ skill.description }}</p>
                    <div v-if="isSkillExpanded(skill.name)" class="skill-detail">
                      <p v-if="skill.path" class="skill-meta">
                        <span class="skill-meta-label">{{ t('Path') }}</span>
                        <button class="inline-path-button" @click.stop="openAssetPath(skill.path)">{{ skill.path }}</button>
                      </p>
                      <pre v-if="skill.content" class="asset-code-preview"><code>{{ skill.content }}</code></pre>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </template>
        </div>

        <div id="subagents" class="card">
          <div class="settings-card-header settings-card-header--split">
            <div>
              <p class="section-title">{{ t('Subagents') }}</p>
              <p class="hint">
                {{ t('These are the subagents of the') }} <strong>{{ assetWorkspaceLabel }}</strong> {{ t('workspace, saved in its own') }} <code>subagents/</code> {{ t('folder and shared with Claude Code and opencode. Ask an agent in chat to delegate a task; subagents are not slash commands.') }}
              </p>
              <p class="hint">{{ t('Subagents installed directly in a provider may also be available in its chats.') }} <a class="settings-help-link" href="https://www.raffaelefarinaro.com/ciaobot/builtin.html#extend" target="_blank" rel="noopener noreferrer">{{ t('About extensions') }}</a></p>
            </div>
            <div class="settings-card-header-actions">
              <button class="set-link set-link--quiet" type="button" @click="createAssetViaChat('subagent')">{{ t('Ask Ciao to write one') }}</button>
              <button class="btn-small" type="button" :aria-expanded="showAddSubagent" @click="toggleAddSubagent">
                {{ showAddSubagent ? t('Cancel') : t('New subagent') }}
              </button>
            </div>
          </div>

          <div v-if="showAddSubagent" class="settings-form-panel">
            <div class="settings-field-grid">
              <label class="settings-field"><span class="ws-label">{{ t('Name') }}</span>
                <input class="routine-input" v-model="newSubagentName" :disabled="addingSubagent" placeholder="e.g. pr-reviewer" />
              </label>
              <div class="settings-field">
                <label class="ws-label" :for="`${uid}-new-agent-description`">{{ t('Description') }}</label>
                <DictationField @recording="recording.newAgentDescription = $event">
                  <input :id="`${uid}-new-agent-description`" class="routine-input" v-model="newSubagentDescription" :disabled="addingSubagent" :placeholder="t('When this subagent should be used')" />
                </DictationField>
              </div>
              <div class="settings-field settings-field--wide">
                <label class="ws-label" :for="`${uid}-new-agent-prompt`">{{ t('Instructions') }}</label>
                <DictationField @recording="recording.newAgentPrompt = $event">
                  <textarea :id="`${uid}-new-agent-prompt`" class="routine-textarea" v-model="newSubagentPrompt" :disabled="addingSubagent" rows="8" :placeholder="t('Write the subagent behavior, constraints, and output format.')"></textarea>
                </DictationField>
              </div>
            </div>
            <div class="action-row settings-actions">
              <button class="btn-primary btn-small" @click="addSubagent" :disabled="dictating || addingSubagent || !newSubagentName.trim() || !newSubagentDescription.trim() || !newSubagentPrompt.trim()">
                {{ addingSubagent ? t('Creating...') : t('Create subagent') }}
              </button>
            </div>
            <div v-if="addSubagentResult" class="action-result" :class="{ '--error': addSubagentError }">{{ addSubagentResult }}</div>
          </div>
          <div v-if="assetLifecycleResult" class="action-result" :class="{ '--error': assetLifecycleError }">{{ assetLifecycleResult }}</div>

          <SettingsListSkeleton v-if="!agentAssetsLoaded" :label="t('Loading subagents')" variant="assets" :count="3" />
          <template v-else-if="agentAssetListError('subagents')">
            <p class="hint hint--warn">{{ agentAssetListError('subagents') }}</p>
          </template>
          <template v-else>
            <p v-if="!subagentAssets.length" class="set-empty">
              <strong>{{ t('No subagents yet.') }}</strong>
              {{ t('A subagent is a specialist Ciao hands part of a task to, with its own instructions.') }}
              <button class="set-link" type="button" @click="toggleAddSubagent">{{ t('Create one') }}</button>
            </p>
            <div v-else class="skill-list">
              <div
                v-for="agent in subagentAssets"
                :key="`${agent.source}:${agent.name}:${agent.path}`"
                class="skill-row"
                :class="{ expanded: isSubagentExpanded(agent) }"
                @click="toggleSubagent(agent)"
              >
                <div class="skill-main">
                  <div class="skill-title-row command-title-row">
                    <span class="skill-chevron">{{ isSubagentExpanded(agent) ? '&#9662;' : '&#9656;' }}</span>
                    <span class="skill-name">{{ agent.name }}</span>
                    <span class="skill-badges">
                      <span :class="assetOriginClass(subagentOrigin(agent))">{{ assetOriginLabel(subagentOrigin(agent)) }}</span>
                      <button
                        v-if="agent.editable"
                        type="button"
                        class="set-link"
                        :aria-label="t('Edit subagent {name}').replace('{name}', () => agent.name)"
                        @click.stop="openSubagentEditor(agent)"
                      >{{ t('Edit') }}</button>
                    </span>
                  </div>
                  <p v-if="agent.description" class="skill-description">{{ agent.description }}</p>
                  <p v-else class="skill-description muted-text">{{ t('No description.') }}</p>
                  <div v-if="isSubagentExpanded(agent)" class="skill-detail">
                    <p class="skill-meta">
                      <span class="skill-meta-label">{{ t('Path') }}</span>
                      <button class="inline-path-button" @click.stop="openAssetPath(agent.path)">{{ agent.path }}</button>
                    </p>
                    <p v-if="agent.vault_path" class="skill-meta">
                      <span class="skill-meta-label">{{ t('Vault') }}</span>
                      <button class="inline-path-button" @click.stop="openAssetPath(agent.vault_path)">{{ agent.vault_path }}</button>
                    </p>
                    <div v-if="agent.editable" class="asset-actions">
                      <button class="btn-small" @click.stop="startEditSubagent(agent)" :disabled="savingSubagent === agent.name">
                        {{ t('Edit') }}
                      </button>
                      <button class="btn-small btn-danger" @click.stop="deleteSubagent(agent)" :disabled="savingSubagent === agent.name">
                        {{ savingSubagent === agent.name ? t('Working...') : t('Delete') }}
                      </button>
                    </div>
                    <div v-if="editingSubagent === agent.name" class="settings-form-panel asset-edit-panel" @click.stop>
                      <div class="settings-field">
                        <label class="ws-label" :for="`${uid}-agent-description`">{{ t('Description') }}</label>
                        <DictationField @recording="recording.agentDescription = $event">
                          <input :id="`${uid}-agent-description`" class="routine-input" v-model="editSubagentDescription" :disabled="savingSubagent === agent.name" />
                        </DictationField>
                      </div>
                      <div class="settings-field">
                        <label class="ws-label" :for="`${uid}-agent-prompt`">{{ t('Instructions') }}</label>
                        <DictationField @recording="recording.agentPrompt = $event">
                          <textarea :id="`${uid}-agent-prompt`" class="routine-textarea" v-model="editSubagentContent" :disabled="savingSubagent === agent.name" rows="10"></textarea>
                        </DictationField>
                      </div>
                      <div class="action-row settings-actions">
                        <button class="btn-primary btn-small" @click.stop="saveSubagent(agent)" :disabled="dictating || savingSubagent === agent.name || !editSubagentDescription.trim() || !editSubagentContent.trim()">
                          {{ savingSubagent === agent.name ? t('Saving...') : t('Save subagent') }}
                        </button>
                        <button class="btn-small" @click.stop="cancelEditSubagent" :disabled="savingSubagent === agent.name">{{ t('Cancel') }}</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </template>
        </div>

        <div id="commands" class="card">
          <div class="settings-card-header settings-card-header--split">
            <div>
              <p class="section-title">{{ t('Commands') }}</p>
              <p class="hint">
                {{ t('These are the slash commands of the') }} <strong>{{ assetWorkspaceLabel }}</strong> {{ t('workspace, saved in its own') }} <code>commands/</code> {{ t('folder and shared with Claude Code and opencode. Type') }} <code>/name</code> {{ t('in a chat to run one.') }}
              </p>
              <p class="hint">{{ t('Commands installed directly in a provider can also work in its chats, even if they are not shown here.') }} <a class="settings-help-link" href="https://www.raffaelefarinaro.com/ciaobot/builtin.html#commands" target="_blank" rel="noopener noreferrer">{{ t('How commands work') }}</a></p>
            </div>
            <div class="settings-card-header-actions">
              <button class="set-link set-link--quiet" type="button" @click="createAssetViaChat('command')">{{ t('Ask Ciao to write one') }}</button>
              <button class="btn-small" type="button" :aria-expanded="showAddCommand" @click="toggleAddCommand">
                {{ showAddCommand ? t('Cancel') : t('New command') }}
              </button>
            </div>
          </div>

          <div v-if="showAddCommand" class="settings-form-panel">
            <div class="settings-field-grid">
              <label class="settings-field"><span class="ws-label">{{ t('Name') }}</span>
                <input class="routine-input" v-model="newCommandName" :disabled="addingCommand" placeholder="e.g. summarize-decision" />
              </label>
              <label class="settings-field"><span class="ws-label">{{ t('Argument hint') }}</span>
                <input class="routine-input" v-model="newCommandArgumentHint" :disabled="addingCommand" placeholder="e.g. &lt;notes&gt;" />
              </label>
              <div class="settings-field settings-field--wide">
                <label class="ws-label" :for="`${uid}-new-command-description`">{{ t('Description') }}</label>
                <DictationField @recording="recording.newCommandDescription = $event">
                  <input :id="`${uid}-new-command-description`" class="routine-input" v-model="newCommandDescription" :disabled="addingCommand" :placeholder="t('What this slash command does')" />
                </DictationField>
              </div>
              <div class="settings-field settings-field--wide">
                <label class="ws-label" :for="`${uid}-new-command-prompt`">{{ t('Prompt') }}</label>
                <DictationField @recording="recording.newCommandPrompt = $event">
                  <textarea :id="`${uid}-new-command-prompt`" class="routine-textarea" v-model="newCommandPrompt" :disabled="addingCommand" rows="8" :placeholder="t('Write the command prompt. Use $ARGUMENTS where the user\'s command text should be inserted.')"></textarea>
                </DictationField>
              </div>
            </div>
            <div class="action-row settings-actions">
              <button class="btn-primary btn-small" @click="addCommand" :disabled="dictating || addingCommand || !newCommandName.trim() || !newCommandDescription.trim() || !newCommandPrompt.trim()">
                {{ addingCommand ? t('Creating...') : t('Create command') }}
              </button>
            </div>
            <div v-if="addCommandResult" class="action-result" :class="{ '--error': addCommandError }">{{ addCommandResult }}</div>
          </div>

          <div v-if="assetLifecycleResult" class="action-result" :class="{ '--error': assetLifecycleError }">{{ assetLifecycleResult }}</div>

          <SettingsListSkeleton v-if="!agentAssetsLoaded" :label="t('Loading commands')" variant="assets" :count="3" />
          <template v-else-if="agentAssetListError('commands')">
            <p class="hint hint--warn">{{ agentAssetListError('commands') }}</p>
          </template>
          <template v-else>
            <p v-if="!commandAssets.length" class="set-empty">
              <strong>{{ t('No slash commands yet.') }}</strong>
              {{ t('A command is a saved prompt you run by typing') }} <code>/name</code> {{ t('in a chat.') }}
              <button class="set-link" type="button" @click="toggleAddCommand">{{ t('Create one') }}</button>
            </p>
            <div v-else class="skill-list">
              <div
                v-for="command in commandAssets"
                :key="commandKey(command)"
                class="skill-row command-row"
                :class="{ expanded: isCommandExpanded(command) }"
                @click="toggleCommand(command)"
              >
                <div class="skill-main">
                  <div class="skill-title-row command-title-row">
                    <span class="skill-chevron">{{ isCommandExpanded(command) ? '&#9662;' : '&#9656;' }}</span>
                    <span class="command-name">/{{ command.name }}</span>
                    <span v-if="command.argument_hint" class="command-args">{{ command.argument_hint }}</span>
                    <span class="skill-badges">
                      <span :class="assetOriginClass(commandOrigin(command))">{{ assetOriginLabel(commandOrigin(command)) }}</span>
                      <button
                        v-if="command.editable"
                        type="button"
                        class="set-link"
                        :aria-label="t('Edit command /{name}').replace('{name}', () => command.name)"
                        @click.stop="openCommandEditor(command)"
                      >{{ t('Edit') }}</button>
                    </span>
                  </div>
                  <p v-if="command.description" class="skill-description">{{ command.description }}</p>
                  <p v-else class="skill-description muted-text">{{ t('No description.') }}</p>
                  <div v-if="isCommandExpanded(command)" class="skill-detail">
                    <p v-if="command.argument_hint" class="skill-meta">
                      <span class="skill-meta-label">{{ t('Arguments') }}</span>
                      <code class="command-path">{{ command.argument_hint }}</code>
                    </p>
                    <p class="skill-meta">
                      <span class="skill-meta-label">{{ t('Source') }}</span>
                      {{ command.source }}
                    </p>
                    <p v-if="command.path" class="skill-meta">
                      <span class="skill-meta-label">{{ t('Path') }}</span>
                      <button class="inline-path-button" @click.stop="openAssetPath(command.path)">{{ command.path }}</button>
                    </p>
                    <p v-if="command.vault_path" class="skill-meta">
                      <span class="skill-meta-label">{{ t('Vault') }}</span>
                      <button class="inline-path-button" @click.stop="openAssetPath(command.vault_path)">{{ command.vault_path }}</button>
                    </p>
                    <div v-if="command.editable" class="asset-actions">
                      <button class="btn-small" @click.stop="startEditCommand(command)" :disabled="savingCommand === command.name">
                        {{ t('Edit') }}
                      </button>
                      <button class="btn-small btn-danger" @click.stop="deleteCommand(command)" :disabled="savingCommand === command.name">
                        {{ savingCommand === command.name ? t('Working...') : t('Delete') }}
                      </button>
                    </div>
                    <div v-if="editingCommand === command.name" class="settings-form-panel asset-edit-panel" @click.stop>
                      <div class="settings-field-grid">
                        <div class="settings-field">
                          <label class="ws-label" :for="`${uid}-command-description`">{{ t('Description') }}</label>
                          <DictationField @recording="recording.commandDescription = $event">
                            <input :id="`${uid}-command-description`" class="routine-input" v-model="editCommandDescription" :disabled="savingCommand === command.name" />
                          </DictationField>
                        </div>
                        <label class="settings-field"><span class="ws-label">{{ t('Argument hint') }}</span>
                          <input class="routine-input" v-model="editCommandArgumentHint" :disabled="savingCommand === command.name" />
                        </label>
                        <div class="settings-field settings-field--wide">
                          <label class="ws-label" :for="`${uid}-command-prompt`">{{ t('Prompt') }}</label>
                          <DictationField @recording="recording.commandPrompt = $event">
                            <textarea :id="`${uid}-command-prompt`" class="routine-textarea" v-model="editCommandContent" :disabled="savingCommand === command.name" rows="10"></textarea>
                          </DictationField>
                        </div>
                      </div>
                      <div class="action-row settings-actions">
                        <button class="btn-primary btn-small" @click.stop="saveCommand(command)" :disabled="dictating || savingCommand === command.name || !editCommandDescription.trim() || !editCommandContent.trim()">
                          {{ savingCommand === command.name ? t('Saving...') : t('Save command') }}
                        </button>
                        <button class="btn-small" @click.stop="cancelEditCommand" :disabled="savingCommand === command.name">{{ t('Cancel') }}</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </template>
        </div>

        <div id="mcp" class="card">
          <div class="settings-card-header">
            <p class="section-title">{{ t('MCP servers') }}</p>
            <p class="hint">{{ t('Each agent manages its own MCP servers and sign-ins. A button opens that agent\'s own MCP command in the terminal.') }}</p>
          </div>
          <SettingsListSkeleton v-if="!providerKeysLoaded" :label="t('Loading MCP servers')" variant="mcp" :count="3" />
          <template v-else>
            <template v-for="(conn, id) in providerKeys?.connections" :key="id">
              <ProviderMcpButton v-if="conn.mcp_command" :connection="conn" />
            </template>
            <button class="set-link set-link--quiet" type="button" @click="createAssetViaChat('mcp')">{{ t('Ask Ciao to add one') }}</button>
          </template>
        </div>
      </template>

      </div>

      <!-- The rail repeats no task controls: actual section navigation, facts
           already known by this tab, and links to the owning provider page. -->
      <aside class="page-rail settings-rail" :aria-label="t('About this page')">
        <DockedWindow v-if="tocItems.length > 1" id="settings-toc-title" :title="t('On this page')" class="settings-toc-window">
          <nav class="settings-toc docked-list docked-list--end" :aria-label="t('Sections on this page')">
            <button
              v-for="item in tocItems"
              :key="item.id"
              type="button"
              class="settings-toc-item docked-row"
              :aria-current="item.id === activeTocId ? 'location' : undefined"
              @click="scrollToSection(item.id)"
            ><span class="docked-row-title">{{ item.label }}</span></button>
          </nav>
        </DockedWindow>

        <DockedWindow v-if="currentTab === 'home'" id="settings-install-title" :title="t('This install')">
          <p class="docked-window-note">{{ t('Connected engine:') }} {{ engineHost }}</p>
          <SkeletonLoader v-if="packageLoading && !packageStatus" :label="t('Checking this install')" variant="custom" aria-hidden="true">
            <dl class="docked-facts">
              <div v-for="row in 2" :key="row" class="docked-fact">
                <dt><span class="sk-line sk-line--sub" style="width: 64px"></span></dt>
                <dd><span class="sk-line" style="width: 72px"></span></dd>
              </div>
            </dl>
          </SkeletonLoader>
          <dl v-else-if="packageStatus" class="docked-facts">
            <div class="docked-fact"><dt>{{ t('Version') }}</dt><dd>{{ packageStatus.current_version || t('Not reported') }}</dd></div>
            <div class="docked-fact"><dt>{{ t('Updates') }}</dt><dd :class="{ 'docked-attention': !!packageStatus.error }">{{ installUpdateLabel }}</dd></div>
          </dl>
          <p v-else class="docked-window-empty">{{ t('Package status unavailable.') }}</p>
          <p class="docked-window-note">{{ t('Settings on this page apply to the whole install unless a row names a device.') }}</p>
        </DockedWindow>
        <DockedWindow v-if="currentTab === 'home' && desktopClient" id="settings-mac-summary" :title="t('This Mac')">
          <dl class="docked-facts">
            <div class="docked-fact"><dt>{{ t('Start at sign-in') }}</dt><dd>{{ t(macDeviceSummary.login) }}</dd></div>
            <div class="docked-fact"><dt>{{ t('Menu bar') }}</dt><dd>{{ t(macDeviceSummary.menuBar) }}</dd></div>
          </dl>
        </DockedWindow>


        <DockedWindow v-if="currentTab === 'devices'" id="settings-access-title" :title="t('Access')">
          <dl class="docked-facts">
            <div class="docked-fact"><dt>{{ t('Password') }}</dt><dd>{{ t('Always required') }}</dd></div>
            <div class="docked-fact"><dt>{{ t('This browser') }}</dt><dd>{{ authSettings?.on_host === true ? t('On this host') : authSettings?.on_host === false ? t('Another device') : t('Not reported') }}</dd></div>
          </dl>
          <p class="docked-window-note">{{ t('Only an HTTPS address can pair the iPhone app, install the web app or receive push notifications.') }}</p>
        </DockedWindow>


        <DockedWindow v-if="currentTab === 'providers'" id="settings-rail-status-title" :title="t('Provider status')" class="settings-rail-status">
          <SkeletonLoader v-if="!providerKeysLoaded" :label="t('Checking provider status')" variant="custom" aria-hidden="true">
            <dl class="docked-facts">
              <div v-for="row in 2" :key="row" class="docked-fact">
                <dt><span class="sk-line sk-line--sub" style="width: 76px"></span></dt>
                <dd><span class="sk-line" style="width: 58px"></span></dd>
              </div>
            </dl>
          </SkeletonLoader>
          <p v-else-if="providerKeysError" class="docked-window-empty">{{ providerKeysError }}</p>
          <dl v-else-if="providerKeys?.connections && Object.keys(providerKeys.connections).length" class="docked-facts">
            <div v-for="(conn, connKey) in providerKeys.connections" :key="connKey" class="docked-fact">
              <dt>{{ conn.label || connKey }}</dt>
              <dd :class="{ 'docked-attention': conn.state === 'failed' || conn.state === 'adapter_missing' }">{{ t(providerStateView(String(connKey), conn.state).label) }}</dd>
            </div>
          </dl>
          <p v-else class="docked-window-empty">{{ providerKeys?.connections ? t('No provider status reported.') : t('Provider status unavailable.') }}</p>
          <p v-if="providerKeysLoaded && providerKeys && !providerKeysError" class="docked-window-note">{{ t('Verify re-reads CLI status and models. It does not test upstream credentials.') }}</p>
        </DockedWindow>

        <DockedWindow v-if="currentTab === 'advanced'" id="settings-system-status-title" :title="t('System status')">
          <dl class="docked-facts">
            <div class="docked-fact"><dt>{{ t('Program') }}</dt><dd>{{ advancedProgramLabel }}</dd></div>
            <div class="docked-fact"><dt>{{ t('Host update') }}</dt><dd>{{ advancedHostUpdateLabel }}</dd></div>
            <div class="docked-fact"><dt>{{ t('Workspace health') }}</dt><dd :class="{ 'docked-attention': housekeeping.healthIssueCount > 0 }">{{ workspaceHealthLabel }}</dd></div>
          </dl>
          <p class="docked-window-note">{{ t('Program updates and memory backup remain separate operations.') }}</p>
        </DockedWindow>


        <DockedWindow v-if="currentTab === 'workspace'" id="settings-workspace-registry-title" :title="t('Workspaces')">
          <dl class="docked-facts">
            <div class="docked-fact"><dt>{{ t('Active') }}</dt><dd>{{ workspaceActiveCount }}</dd></div>
            <div class="docked-fact"><dt>{{ t('Archived') }}</dt><dd>{{ workspaceArchivedCount }}</dd></div>
            <div class="docked-fact"><dt>{{ t('Current') }}</dt><dd>{{ currentWorkspaceLabel }}</dd></div>
          </dl>
          <div class="docked-list docked-list--end">
            <RouterLink class="docked-row" to="/settings/extensions"><span class="docked-row-title">{{ t('Extensions') }}</span><span class="docked-row-detail">{{ t('Skills, subagents, commands and MCP servers') }}</span></RouterLink>
          </div>
          <p class="docked-window-note">{{ t('List order sets the sidebar order and the default 1–9 workspace shortcuts.') }}</p>
        </DockedWindow>

        <DockedWindow v-if="currentTab === 'extensions'" id="settings-extensions-rail-title" :title="t('Where they live')" class="settings-rail-extensions">
          <dl class="docked-facts">
            <div class="docked-fact"><dt>{{ t('Skills') }}</dt><dd><code>skills/</code></dd></div>
            <div class="docked-fact"><dt>{{ t('Subagents') }}</dt><dd><code>subagents/</code></dd></div>
            <div class="docked-fact"><dt>{{ t('Commands') }}</dt><dd><code>commands/</code></dd></div>
            <div class="docked-fact"><dt>{{ t('MCP servers') }}</dt><dd>{{ t('In each CLI') }}</dd></div>
          </dl>
          <div class="docked-list docked-list--end">
            <RouterLink class="docked-row" to="/settings/providers#chat-providers" @click.capture="rememberProviderLinkFocus">
              <span class="docked-row-title">{{ t('Review provider status') }}</span>
              <span class="docked-row-detail">{{ t('CLI-provided assets and sign-in') }}</span>
            </RouterLink>
          </div>
          <p class="docked-window-note">{{ t('Custom extensions are saved in') }} {{ assetWorkspaceLabel }}{{ t('\'s own folders. Provider-installed ones stay with each CLI; Ciaobot does not infer MCP server health or credentials.') }}</p>
        </DockedWindow>

      </aside>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
// First import: the shared Settings sheet must precede every panel's own
// scoped styles in the chunk's CSS (settingsPanels.css explains why).
import './settings/settingsPanels.css'
import CiaoMark from './CiaoMark.vue'
import DockedWindow from './DockedWindow.vue'
import SkeletonLoader from './SkeletonLoader.vue'
import SettingsListSkeleton from './settings/SettingsListSkeleton.vue'
import SettingsProvidersSkeleton from './settings/SettingsProvidersSkeleton.vue'
import UpdateProgressView from './UpdateProgressView.vue'
import SettingsAllWorkspaces from './settings/SettingsAllWorkspaces.vue'
import { ref, computed, nextTick, onMounted, onUnmounted, watch, provide, useId } from 'vue'
import DictationField from './DictationField.vue'
import { useRoute, useRouter } from 'vue-router'
import { api } from '../lib/api'
import { withoutProviderCatalogs } from '../lib/modelCatalogs'
import { isDesktopClient, isIosClient, isPhone } from '../lib/pwaPlatform'
import { describeInterruptedCards, type RestartBlocker } from '../lib/restartBlockers'
import { errorMessage, apiErrorMessage, errorPayload, errorPayloadList } from '../lib/errorMessage'
import {
  DEFAULT_FONT_SCALE,
  FONT_SCALE_STEP,
  MAX_FONT_SCALE,
  MIN_FONT_SCALE,
  useFontScale,
} from '../composables/useFontScale'
import { useAppearanceSettings } from '../composables/useAppearanceSettings'
import { readLocalTheme, type Theme } from '../lib/appearance'
import type {
  AgentAssetsResponse,
  CommandAsset,
  CommandsResponse,
  CreatedAgentAssetResponse,
  DeployResult,
  LocalStatus,
  ModelsResponse,
  ProviderConfigSettings,
  ProviderConnection,
  RoutineSettings,
  SkillInventoryItem,
  SlashCommand,
  SubagentAsset,
  WorkspaceHealthResponse,
  PackageStatus,
  PackageChangelog,
  PackageUpdateResult,
  LocalHandbackResult,
} from '../lib/types'
import { askConfirm } from '../lib/confirm'
import {
  WORKSPACE_ADMIN_KEY,
  useWorkspaceAdmin,
} from '../composables/useWorkspaceAdmin'
import { useFileViewerStore } from '../stores/fileViewer'
import { useProjectStore } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import { invalidateProviderReads, providerGeneration, providerMutation, providerMutationIsCurrent, providerRead, providerReadIsCurrent, subscribeProviderRefresh, waitForProviderMutation } from '../lib/providerOperations'
import { useHousekeepingStore } from '../stores/housekeeping'
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui'
import PaneHeader from './PaneHeader.vue'
import HostTerminalButton from './HostTerminalButton.vue'
import ProviderUpdateButton from './ProviderUpdateButton.vue'
import { useCommandCopy } from '../composables/useCommandCopy'
import ProviderInventory from './settings/ProviderInventory.vue'
import ProviderSignInGuidance from './settings/ProviderSignInGuidance.vue'
import ProviderInstallBlock from './settings/ProviderInstallBlock.vue'
import ProviderStateBadge from './settings/ProviderStateBadge.vue'
import { isMissingInstall, providerStateView } from '../lib/providerState'
import WorkspaceMoveDialog from './WorkspaceMoveDialog.vue'
import ModelSelector from './ModelSelector.vue'
import {
  DEFAULT_INSIGHTS_SELECTION,
  DEFAULT_MODE_SELECTION,
  DEFAULT_MODEL_SELECTION,
  DEFAULT_THINKING_SELECTION,
  PROVIDER_MODE_OPTIONS,
  useProviderChoices,
  type AliasProviderKey,
} from '../composables/useProviderChoices'
import SettingsDevices from './settings/SettingsDevices.vue'
import SettingsServer from './settings/SettingsServer.vue'
import SettingsVoiceModels from './settings/SettingsVoiceModels.vue'
import SettingsAppInstall from './settings/SettingsAppInstall.vue'
import SettingsNotifications from './settings/SettingsNotifications.vue'
import SettingsMacUpdates from './settings/SettingsMacUpdates.vue'
import SettingsMacDevice from './settings/SettingsMacDevice.vue'
import SettingsKeyboardShortcuts from './settings/SettingsKeyboardShortcuts.vue'
import SettingsEngineLogin from './settings/SettingsEngineLogin.vue'
import ProviderMcpButton from './ProviderMcpButton.vue'
import SettingsAppearance from './settings/SettingsAppearance.vue'
import SettingsLanguage from './settings/SettingsLanguage.vue'
import SettingsRadioGroup from './settings/SettingsRadioGroup.vue'
import SettingsMemoryBackup from './settings/SettingsMemoryBackup.vue'
import SettingsWorkspaceOverview from './settings/SettingsWorkspaceOverview.vue'
import SettingsClaudeTrim from './settings/SettingsClaudeTrim.vue'
import type { ModelSection } from '../lib/modelSections'
import { EXTENSION_SECTIONS, settingsTabLabel, type ExtensionSectionId } from '../lib/settingsNav'
import { workspaceLabel } from '../lib/workspaceLabel'
import { BYPASS_NOTE, permissionDocsFor } from '../lib/permissionDocs'
import { assetOriginClass, assetOriginLabel, commandOrigin, subagentOrigin } from '../lib/assetOrigin'


const uid = useId()
const recording = ref({
  newAgentDescription: false, newAgentPrompt: false, agentDescription: false, agentPrompt: false,
  newCommandDescription: false, newCommandPrompt: false, commandDescription: false, commandPrompt: false,
})
const dictating = computed(() => Object.values(recording.value).some(Boolean))
const emit = defineEmits<{ 'open-sidebar': [] }>()

const route = useRoute()
/** Read once: the marker never changes while the page lives. */
const engineHost = window.location.hostname || 'Not reported'
const desktopClient = isDesktopClient()
const iosClient = isIosClient()
const phone = isPhone()
const router = useRouter()
const fileViewer = useFileViewerStore()
const projectStore = useProjectStore()
const taskStore = useTaskStore()
const housekeeping = useHousekeepingStore()

const macDeviceSummary = ref({ login: 'Checking…', menuBar: 'Checking…' })
const currentTab = computed(() => {
  const tab = (route.params.tab as string) || 'home'
  return tab
})
// The Workspace page is about one workspace first, so its header names it.
const pageTag = computed(() => (
  currentTab.value === 'workspace'
    ? `${workspaceLabel(projectStore.activeWorkspace)} · ${t('Workspace')}`
    : settingsTabLabel(route.path)
))

// ── Keyboard shortcuts: the common four, the rest behind a disclosure ────

// ── On this page ─────────────────────────────────────────────────────────
// Read from the rendered tab, not a hand-kept list: a section is any
// top-level .card with a .section-title, so conditional sections (debug,
// client scope, loading states) appear and disappear with the page itself.
type TocItem = { id: string; label: string }
const bodyEl = ref<HTMLElement | null>(null)
const mainEl = ref<HTMLElement | null>(null)
const tocItems = ref<TocItem[]>([])
const activeTocId = ref('')
let tocObserver: MutationObserver | null = null

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section'
}

function tocSections(): HTMLElement[] {
  const main = mainEl.value
  if (!main) return []
  return Array.from(main.querySelectorAll<HTMLElement>('.card')).filter(card => (
    card.parentElement?.closest('.card') == null
    && card.querySelector('.section-title')
  ))
}

function rebuildToc(): void {
  const used = new Set<string>()
  const items: TocItem[] = []
  for (const card of tocSections()) {
    const label = card.querySelector('.section-title')?.textContent?.trim() || ''
    if (!label) continue
    let id = card.id
    if (!id || used.has(id)) {
      const base = `settings-${slugify(label)}`
      id = base
      for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`
      card.id = id
    }
    used.add(id)
    items.push({ id, label })
  }
  const same = items.length === tocItems.value.length
    && items.every((item, i) => item.id === tocItems.value[i].id && item.label === tocItems.value[i].label)
  if (!same) tocItems.value = items
  updateActiveToc()
}

// The active entry is the last section whose top has scrolled past a line a
// little below the pane's top edge.
function updateActiveToc(): void {
  const body = bodyEl.value
  if (!body || !tocItems.value.length) return
  const line = body.getBoundingClientRect().top + 96
  let active = tocItems.value[0].id
  for (const item of tocItems.value) {
    const el = document.getElementById(item.id)
    if (el && el.getBoundingClientRect().top <= line) active = item.id
  }
  activeTocId.value = active
}

function onBodyScroll(): void {
  updateActiveToc()
}

function scrollToSection(id: string): void {
  const el = document.getElementById(id)
  if (!el) return
  const reduce = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollIntoView?.({ block: 'start', behavior: reduce ? 'auto' : 'smooth' })
  // Move focus with the view so keyboard users land in the section too.
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1')
  el.focus({ preventScroll: true })
  activeTocId.value = id
}

watch(currentTab, () => {
  void nextTick(rebuildToc)
})

onMounted(() => {
  void nextTick(rebuildToc)
  if (mainEl.value && typeof MutationObserver !== 'undefined') {
    tocObserver = new MutationObserver(rebuildToc)
    tocObserver.observe(mainEl.value, { childList: true, subtree: true, characterData: true })
  }
})

onUnmounted(() => {
  tocObserver?.disconnect()
  tocObserver = null
})

// ── GitHub star nudge, mirrored onto the open-source card ─────────────────
// The home strip's ask-style action is the source of truth: the backend gates
// it on a `starred` receipt (permanent) or a "Later" snooze, so this simply
// reflects whether the ask is currently live. The strip's own toast is the
// success feedback when the backend button runs; here the button disappears,
// which is feedback enough.
const starPending = ref(false)
const showStarNudge = computed(() =>
  housekeeping.actions.some(action => action.id === 'github-star'),
)

async function starOnGitHub(): Promise<void> {
  if (starPending.value) return
  starPending.value = true
  try {
    const { ok, summary } = await housekeeping.run('github-star')
    if (ok) {
      projectStore.pushToast({
        chat_id: '',
        title: '★ Starred — thank you!',
        body: summary || 'It genuinely helps other developers discover Ciaobot.',
      })
    } else if (summary) {
      projectStore.pushErrorToast('Could not star the repository', summary)
    }
  } catch (e) {
    projectStore.pushErrorToast('Could not star the repository', e instanceof Error ? e.message : String(e))
  } finally {
    starPending.value = false
  }
}

async function dismissStarNudge(): Promise<void> {
  await housekeeping.dismiss('github-star')
}

const expandedSkills = ref<Record<string, boolean>>({})
const expandedCommands = ref<Record<string, boolean>>({})
const expandedSubagents = ref<Record<string, boolean>>({})

// ── Appearance settings ────────────────────────────────────────────────────
const activeTheme = ref<Theme>('system')
// The scale itself, its bounds, its step and its persistence live in
// useFontScale, shared with the global zoom shortcuts. Only the displayed
// percentage is Settings' own: the scale is anchored to DEFAULT_FONT_SCALE,
// which reads as "100%".
const { fontScale, adjust: adjustFontScale, reset: resetFontScale } = useFontScale()
const appearance = useAppearanceSettings()
const fontScalePercent = computed(() => Math.round((fontScale.value / DEFAULT_FONT_SCALE) * 100))

function loadAppearanceSettings() {
  activeTheme.value = appearance.settings.value.theme ?? readLocalTheme()
}

// Theme and font size are engine-wide: apply here at once, then store on the
// engine so every device follows. A failed save reloads the engine value.
const THEME_OPTIONS = computed<{ value: Theme; label: string }[]>(() => [
  { value: 'dark', label: t('Dark') },
  { value: 'light', label: t('Light') },
  { value: 'system', label: t('System') },
])
const appearanceError = ref('')
// Another device (or the first load) can move the engine theme while Settings is open.
// While a choice is being saved the control shows that choice, not the engine's
// answer to an earlier one.
watch([() => appearance.settings.value.theme, appearance.themeSaves], ([theme, saves]) => {
  if (theme && saves === 0) activeTheme.value = theme
})

function setTheme(theme: Theme) {
  activeTheme.value = theme
  appearanceError.value = ''
  void appearance.saveTheme(theme).catch((cause: unknown) => {
    appearanceError.value = cause instanceof Error ? cause.message : t('Could not save appearance settings.')
  })
}

function isSkillExpanded(name: string) {
  return expandedSkills.value[name] || false
}
function toggleSkill(name: string) {
  expandedSkills.value[name] = !isSkillExpanded(name)
}
function commandKey(command: SlashCommand | CommandAsset) {
  return `${command.source}:${command.name}:${command.path}`
}
function isCommandExpanded(command: SlashCommand | CommandAsset) {
  return expandedCommands.value[commandKey(command)] || false
}
function toggleCommand(command: SlashCommand | CommandAsset) {
  const key = commandKey(command)
  expandedCommands.value[key] = !isCommandExpanded(command)
}
function isSubagentExpanded(agent: SubagentAsset) {
  return expandedSubagents.value[`${agent.source}:${agent.name}:${agent.path}`] || false
}
function toggleSubagent(agent: SubagentAsset) {
  const key = `${agent.source}:${agent.name}:${agent.path}`
  expandedSubagents.value[key] = !isSubagentExpanded(agent)
}
function openAssetPath(path: string) {
  if (!path) return
  void fileViewer.open(path)
}

const actionPending = ref<string | null>(null)
const actionResult = ref('')
const deploySteps = ref<{ step: string; ok: boolean; output?: string }[]>([])

const hasDeployError = computed(() => {
  if (deploySteps.value.some(s => !s.ok)) return true
  if (!actionResult.value) return false
  const successOrPending = [
    'complete',
    'waiting',
    'reloading',
    'cancelled by user',
    'synced with remote'
  ]
  const val = actionResult.value.toLowerCase()
  return !successOrPending.some(str => val.includes(str))
})

const skillsInventory = ref<SkillInventoryItem[]>([])
let skillsLoadSequence = 0
let commandsLoadSequence = 0
let agentAssetsLoadSequence = 0
const skillsLoaded = ref(false)
const skillsError = ref('')
const commands = ref<SlashCommand[]>([])
const commandsLoaded = ref(false)
const commandsError = ref('')
type AgentAssetList = 'subagents' | 'commands'
const agentAssets = ref<{
  subagents: SubagentAsset[] | null
  commands: CommandAsset[] | null
  health?: WorkspaceHealthResponse
} | null>(null)
const agentAssetsLoaded = ref(false)
const agentAssetsError = ref('')

// ── Routine settings (Providers tab) ─────────────────────────────────────────
const routines = ref<RoutineSettings | null>(null)
const routinesError = ref('')
const routinesSaving = ref(false)
const workspaceModels = ref<ModelsResponse | null>(null)

const {
  getProviderSection,
  modelNameFor,
  providerSectionsWithDefault,
  providerDefaultModelOverride,
  providerThinkingOptions,
} = useProviderChoices({ routines, workspaceModels })

interface WorkspaceMoveOperation {
  phase: string
  source: string
  target: string
  error: string
  updated_at: string
  denied?: boolean
}

interface WorkspaceMoveStatus {
  workspace_root: string
  local: boolean
  admin_only?: boolean
  cloud_sync_warning?: string
  operation: WorkspaceMoveOperation | null
}

const workspaceMove = ref<WorkspaceMoveStatus | null>(null)
const workspaceMoveOpen = ref(false)

async function fetchWorkspaceMove() {
  try {
    workspaceMove.value = await api.get<WorkspaceMoveStatus>('/api/workspace-move')
  } catch {
    workspaceMove.value = null
  }
}

// The last move's outcome, for a day after it: the page reloads while the
// engine restarts, so this is where a move that finished — or was undone —
// says so.
const workspaceMoveOutcome = computed(() => {
  const op = workspaceMove.value?.operation
  if (!op) return null
  const age = Date.now() - Date.parse(op.updated_at)
  if (!(age < 24 * 60 * 60 * 1000)) return null
  switch (op.phase) {
    case 'done':
      return { text: `Moved here from ${op.source}.`, error: false }
    case 'failed':
      return { text: `The move to ${op.target} did not start: ${op.error}`, error: true }
    case 'rolled_back':
      return { text: `The move to ${op.target} did not finish and was undone: ${op.error}`, error: true }
    case 'rollback_failed':
      return { text: `The move to ${op.target} failed and could not be undone: ${op.error}`, error: true }
    default:
      return null
  }
})

function onWorkspaceMoveStarted() {
  workspaceMoveOpen.value = false
  restartAndReload('Moving the workspace. Ciaobot will restart from the new folder…')
}

async function fetchRoutines() {
  try {
    routines.value = await api.get<RoutineSettings>('/api/settings/routines')
    routinesError.value = ''
  } catch {
    routinesError.value = t('Failed to load model settings.')
  }
}

async function saveRoutines(patch: Record<string, unknown>) {
  routinesSaving.value = true
  try {
    routines.value = await api.patch<RoutineSettings>('/api/settings/routines', patch)
    notifySaved(t('Model settings saved.'))
  } catch {
    notifyFailed(t('Could not save model settings'), t('Please try again.'))
  } finally {
    routinesSaving.value = false
  }
}

// ── Per-provider default model / thinking (Providers tab) ─────────────────
function providerDefaultModelSectionsFor(provider: AliasProviderKey): ModelSection[] {
  return providerSectionsWithDefault(
    provider,
    DEFAULT_MODEL_SELECTION,
    (effective) => (effective ? `${t('Automatic')} (${modelNameFor(provider, effective)})` : t('Automatic')),
    true, // the entry names the model Automatic resolves to
  )
}

function providerDefaultModelSelectorValue(provider: AliasProviderKey): string {
  return providerDefaultModelOverride(provider) || DEFAULT_MODEL_SELECTION
}

async function saveProviderDefaultModel(provider: AliasProviderKey, value: string | string[]) {
  const selected = Array.isArray(value) ? value[0] || '' : value
  const model = selected === DEFAULT_MODEL_SELECTION ? '' : selected
  const defaults = JSON.parse(
    JSON.stringify(routines.value?.provider_default_models || {}),
  ) as Record<string, string>
  if (model.trim()) defaults[provider] = model.trim()
  else delete defaults[provider]
  await saveRoutines({ provider_default_models: defaults })
  await fetchWorkspaceModels()
}

function providerDefaultThinkingOverride(provider: AliasProviderKey): string {
  return routines.value?.provider_default_thinking?.[provider] || ''
}

function providerDefaultThinkingValue(provider: AliasProviderKey): string {
  return providerDefaultThinkingOverride(provider) || DEFAULT_THINKING_SELECTION
}

/** Segment label: the automatic entry is just "Auto"; levels are capitalised. */
function thinkingOptionLabel(option: { value: string; label: string }): string {
  if (option.value === DEFAULT_THINKING_SELECTION) return 'Auto'
  return option.label.charAt(0).toUpperCase() + option.label.slice(1)
}

async function saveProviderDefaultThinking(provider: AliasProviderKey, value: string) {
  const selected = value === DEFAULT_THINKING_SELECTION ? '' : value
  const defaults = JSON.parse(
    JSON.stringify(routines.value?.provider_default_thinking || {}),
  ) as Record<string, string>
  if (selected) defaults[provider] = selected
  else delete defaults[provider]
  await saveRoutines({ provider_default_thinking: defaults })
}

// ── Per-provider default permission mode (Providers tab) ────────────────
function providerDefaultModeValue(provider: AliasProviderKey): string {
  return routines.value?.provider_default_modes?.[provider] || DEFAULT_MODE_SELECTION
}

async function saveProviderDefaultMode(provider: AliasProviderKey, value: string) {
  const modes = JSON.parse(
    JSON.stringify(routines.value?.provider_default_modes || {}),
  ) as Record<string, string>
  if (value === DEFAULT_MODE_SELECTION) delete modes[provider]
  else modes[provider] = value
  await saveRoutines({ provider_default_modes: modes })
}

// ── Per-provider Session insights model (Providers tab) ────────────────
// Automatic reads the session with that chat's own model; a closed project
// uses its last-active chat (ciao/insights.py::resolve_insights_model).
function providerInsightsModelSelectorValue(provider: AliasProviderKey): string {
  return routines.value?.provider_insights_models?.[provider] || DEFAULT_INSIGHTS_SELECTION
}

function providerInsightsModelSectionsFor(provider: AliasProviderKey): ModelSection[] {
  return providerSectionsWithDefault(provider, DEFAULT_INSIGHTS_SELECTION, () =>
    t('Automatic — same as chat model'),
  )
}

async function saveProviderInsightsModel(provider: AliasProviderKey, value: string | string[]) {
  const selected = Array.isArray(value) ? value[0] || '' : value
  const model = selected === DEFAULT_INSIGHTS_SELECTION ? '' : selected.trim()
  const models = { ...(routines.value?.provider_insights_models || {}) }
  if (model) models[provider] = model
  else delete models[provider]
  await saveRoutines({ provider_insights_models: models })
}

// ── Provider connections (Providers tab, chat providers card) ───────────────────
const providerKeys = ref<ProviderConfigSettings | null>(null)
const providerKeysLoaded = ref(false)
const providerKeysError = ref('')
const providerConnectionPending = ref('')
const providerConnectionResult = ref('')
let providerEpoch = 0
let workspaceTransition = 0
let settingsModelEpoch = 0
let providerViewAlive = true
let providerPendingOwner: symbol | null = null
let deferredProviderRead: Promise<void> | null = null
let providerActionInProgress = false
const unsubscribeProviderRefresh = subscribeProviderRefresh(() => {
  if (!providerViewAlive) return
  for (const key of tabLoads.keys()) {
    if (key.startsWith('providers:')) tabLoads.delete(key)
  }
  if (currentTab.value === 'providers') void fetchProviderKeys()
  else providerKeysLoaded.value = false
})
onUnmounted(() => { providerViewAlive = false; providerPendingOwner = null; providerEpoch++; settingsModelEpoch++; unsubscribeProviderRefresh() })

async function fetchProviderKeys(): Promise<void> {
  const pending = waitForProviderMutation()
  if (pending) {
    if (!deferredProviderRead) {
      deferredProviderRead = pending.then(() => {
        deferredProviderRead = null
        if (providerViewAlive) return fetchProviderKeys()
      })
    }
    return deferredProviderRead
  }
  const epoch = ++providerEpoch
  const result = await providerRead(() => api.get<ProviderConfigSettings>('/api/settings/providers'))
  if (providerViewAlive && epoch === providerEpoch && providerReadIsCurrent(result.generation)) {
    providerKeysLoaded.value = true
    if (!result.value) {
      providerKeysError.value = t('Could not load provider status.')
      return
    }
    providerKeys.value = result.value
    providerKeysError.value = ''
  }
}

// /settings/providers#chat-providers lands on the Chat providers card. The anchor
// only exists once the connections have loaded, so the browser's own hash
// jump misses it, and the router has no scrollBehavior for in-app links (this
// view stays mounted across tabs). Scroll on the first load and on each
// navigation to the anchor — not after every refetch, or Verify/Connect would
// yank the page back to the top of the card.
const chatProvidersCard = ref<HTMLElement | null>(null)
let providerLinkFocusOrigin: HTMLElement | null = null
let providerAnchorFocusOrigin: HTMLElement | null = null
let providerAnchorNavigation = 0
let providerAnchorScrolled = -1
function rememberProviderLinkFocus(event: MouseEvent): void {
  if (event.defaultPrevented || event.detail !== 0 || event.button !== 0
    || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (event.currentTarget instanceof HTMLElement) providerLinkFocusOrigin = event.currentTarget
}
function scrollToChatProvidersIfLinked(): void {
  if (currentTab.value !== 'providers' || route.hash !== '#chat-providers') return
  const navigation = providerAnchorNavigation
  void nextTick(() => {
    if (navigation !== providerAnchorNavigation || providerAnchorScrolled === navigation) return
    const card = chatProvidersCard.value
    if (!card) return
    providerAnchorScrolled = navigation
    card.scrollIntoView?.({ block: 'start' })
    // The link normally unmounts during this navigation. If the person
    // focused another control while loading, leave their focus there.
    const active = document.activeElement
    if (providerAnchorFocusOrigin && (active === document.body || active === providerAnchorFocusOrigin)) {
      card.focus({ preventScroll: true })
    }
    providerAnchorFocusOrigin = null
  })
}
watch(() => route.fullPath, () => {
  providerAnchorNavigation++
  providerAnchorFocusOrigin = providerLinkFocusOrigin
  providerLinkFocusOrigin = null
  scrollToChatProvidersIfLinked()
}, { flush: 'sync' })
watch(chatProvidersCard, scrollToChatProvidersIfLinked, { flush: 'post' })

// Home links land on these cards (#install-app on General from the setup
// card's "How to install", #other-devices on Devices from "Phone setup").
// A link mounts the tab and sets the hash in one navigation and the cards
// mount after the tab flips, so the scroll re-runs on either change. A
// restart card's button lands on #updates (General) or #restart-host
// (Advanced); the pages that became sections land on theirs (router.ts).
const TAB_ANCHORS: Record<string, string[]> = {
  home: ['#install-app', '#updates', '#appearance', '#settings-keyboard-shortcuts'],
  devices: ['#other-devices', '#password'],
  advanced: ['#restart-host', '#voice-models', '#settings-source-checkout'],
  workspace: ['#workspace-health', '#settings-memory-backup'],
  extensions: EXTENSION_SECTIONS.map(section => `#${section.id}`),
}
// The jump bar scrolls its own section; its hash change must not scroll again.
let jumpHash = ''
watch(
  [() => route.hash, currentTab],
  ([hash, tab]) => {
    if (hash === jumpHash) { jumpHash = ''; return }
    if (!TAB_ANCHORS[tab]?.includes(hash)) return
    void nextTick(() => {
      const section = document.getElementById(hash.slice(1))
      section?.scrollIntoView?.({ block: 'start' })
      if (hash === '#workspace-health') section?.focus({ preventScroll: true })
    })
  },
  { immediate: true },
)
// The Extensions sections grow as their lists load, which moves a linked
// section down the page; land on it again once every list is in.
watch(
  () => currentTab.value === 'extensions' && skillsLoaded.value && agentAssetsLoaded.value && providerKeysLoaded.value,
  ready => {
    if (!ready || !TAB_ANCHORS.extensions.includes(route.hash)) return
    void nextTick(() => {
      document.getElementById(route.hash.slice(1))?.scrollIntoView?.({ block: 'start' })
    })
  },
)

// The Ciaobot folder card, and so #settings-ciaobot-folder, mounts only after
// the routines read returns; its anchor waits for that read instead of the tab.
// One scroll per visit, not one per routines refresh.
let folderAnchorScrolled = false
watch(
  [() => route.hash, currentTab, routines],
  ([hash, tab]) => {
    if (tab !== 'advanced' || hash !== '#settings-ciaobot-folder') {
      folderAnchorScrolled = false
      return
    }
    if (folderAnchorScrolled) return
    void nextTick(() => {
      const card = document.getElementById('settings-ciaobot-folder')
      if (!card) return
      folderAnchorScrolled = true
      card.scrollIntoView?.({ block: 'start' })
    })
  },
  { immediate: true },
)

/** Sync with the program's repository is for a developer's checkout: an
 *  install that is an editable deployable checkout. A packaged install (the
 *  Mac app, the installer, a plain package) and a Linux host only restart.
 *  Fails closed while the host state is unknown. */
const canSyncProgram = computed(() => localStatus.value?.restart_only === false)

/** Summary line for the collapsed "What this CLI brings" disclosure. */
function providerBringsCounts(conn: ProviderConnection): string {
  const skills = conn.skills?.length ?? 0
  const skillLabel = conn.ok && !conn.skills
    ? t('skills not read')
    : `${skills} ${skills === 1 ? t('skill or plugin') : t('skills & plugins')}`
  const bundled = conn.bundled_skills?.length
  return bundled ? `${skillLabel}, ${bundled} ${t('built in')}` : skillLabel
}



const providerCommandCopy = useCommandCopy()
async function providerConnectionAction(provider: string, action: 'verify' | 'logout' | 'enable' | 'disable') {
  if (action === 'logout' && !await askConfirm(`Log out of ${provider === 'opencode' ? 'opencode' : 'Claude Code'} on this computer?`, {
    title: t('Log out'),
    confirmLabel: t('Log out'),
    destructive: true,
  })) {
    return
  }
  const workspace = projectStore.activeWorkspace
  if (provider === 'opencode' && action === 'verify'
    && (!workspace || !projectStore.workspaces.some(item => item.name === workspace))) {
    providerConnectionResult.value = t('Select a registered workspace before refreshing.')
    return
  }
  const transition = workspaceTransition
  const taskTransition = taskStore.modelTransition
  const operation = providerMutation(async () => {
    const epoch = ++providerEpoch
    const sharedGeneration = providerGeneration()
    const owner = Symbol('provider mutation')
    const current = () => providerViewAlive && epoch === providerEpoch
      && transition === workspaceTransition && workspace === projectStore.activeWorkspace
      && taskTransition === taskStore.modelTransition
      && providerMutationIsCurrent(sharedGeneration)
    providerActionInProgress = true
    providerConnectionPending.value = provider
    providerPendingOwner = owner
    providerConnectionResult.value = ''
    try {
      taskStore.markModelCatalogUncertain(provider)
      const result = await api.post<ProviderConnection>(`/api/settings/providers/${provider}/${action}`)
      taskStore.clearModelCatalogUncertainty(provider)
      if (!current()) return
      if (action !== 'logout' && providerKeys.value?.connections) {
        providerKeys.value = { ...providerKeys.value, connections: { ...providerKeys.value.connections, [provider]: result } }
      }
      const [settingsResult, sharedResult] = await Promise.all([
        fetchWorkspaceModels(false, workspace), taskStore.fetchModels(workspace),
        ...(provider === 'claude' && (action === 'enable' || action === 'disable') ? [fetchRoutines()] : []),
      ])
      if (!current()) return
      if (settingsResult !== 'success' || sharedResult.status !== 'success') {
        taskStore.markModelCatalogUncertain(provider)
      }
      if (action === 'verify' && provider === 'opencode') {
        if (settingsResult === 'superseded' || sharedResult.status === 'superseded') {
          providerConnectionResult.value = 'Model reads were superseded. Please try again.'
          return
        }
        providerConnectionResult.value = settingsResult === 'success' && sharedResult.status === 'success'
          ? 'Provider and model reads completed. Catalog availability and credential verification are unknown.'
          : 'Model reads failed or are stale. Please try again.'
      } else if (action === 'enable' || action === 'disable') {
        providerConnectionResult.value = `${result.label || provider} ${action === 'enable' ? 'enabled' : 'disabled'}.`
      } else {
        providerConnectionResult.value = action === 'logout' ? t('Logged out.')
          : result.ok ? t('Claude Code connection verified.') : t('Claude Code is not connected.')
      }
    } catch {
      if (current()) providerConnectionResult.value = t('Could not update provider status. Please try again.')
    } finally {
      providerActionInProgress = false
      if (providerViewAlive && providerPendingOwner === owner) {
        providerPendingOwner = null
        providerConnectionPending.value = ''
      }
      if (providerViewAlive) void fetchProviderKeys()
    }
  })
  if (!operation) {
    providerConnectionResult.value = 'Another provider operation is in progress. Please try again.'
    return
  }
  await operation
}

// The skills, commands, subagents and MCP servers below belong to ONE
// workspace: the one selected in the sidebar. Every request carries that name
// so the list and the writes that edit it resolve the same agent root — without
// it, an edit would land in a root the list is not showing.
const assetScope = computed(() => {
  const name = projectStore.activeWorkspace || ''
  return name ? `?workspace=${encodeURIComponent(name)}` : ''
})

// Names the workspace these tabs describe, so the copy can say which one
// rather than implying the list covers the whole install.
const assetWorkspaceLabel = computed(() => projectStore.activeWorkspace || 'selected')

function readAssetInventory(response: unknown): Record<string, unknown> {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('Invalid asset inventory response.')
  }
  const inventory = response as Record<string, unknown>
  if (typeof inventory.error === 'string' && inventory.error) throw new Error(inventory.error)
  return inventory
}

function readAssetList<T>(inventory: Record<string, unknown>, field: AgentAssetList | 'skills'): T[] | null {
  const list = inventory[field]
  // An older or partial inventory can omit the list. A present, malformed
  // list is invalid independently of the other lists and workspace health.
  if (list === undefined) return []
  if (!Array.isArray(list) || list.some((row: unknown) => (
    row === null || typeof row !== 'object' || !('name' in row) || typeof row.name !== 'string'
  ))) {
    return null
  }
  return list as T[]
}

async function fetchSkills() {
  const sequence = ++skillsLoadSequence
  const scope = assetScope.value
  skillsLoaded.value = false
  skillsError.value = ''
  try {
    const inventory = await api.get<unknown>(`/api/admin/skills${scope}`)
    if (sequence === skillsLoadSequence && scope === assetScope.value) {
      const skills = readAssetList<SkillInventoryItem>(readAssetInventory(inventory), 'skills')
      if (!skills) throw new Error('Invalid skills list.')
      skillsInventory.value = skills
    }
  } catch (e) {
    if (sequence === skillsLoadSequence && scope === assetScope.value) {
      skillsError.value = `Failed to load skills: ${errorMessage(e)}`
    }
  } finally {
    if (sequence === skillsLoadSequence && scope === assetScope.value) skillsLoaded.value = true
  }
}

async function fetchCommands() {
  const sequence = ++commandsLoadSequence
  const scope = assetScope.value
  commandsLoaded.value = false
  commandsError.value = ''
  try {
    const res = await api.get<CommandsResponse>(`/api/commands${scope}`)
    if (sequence === commandsLoadSequence && scope === assetScope.value) {
      commands.value = Array.isArray(res.commands) ? res.commands : []
    }
  } catch (e) {
    if (sequence === commandsLoadSequence && scope === assetScope.value) {
      commandsError.value = `Failed to load commands: ${errorMessage(e)}`
    }
  } finally {
    if (sequence === commandsLoadSequence && scope === assetScope.value) commandsLoaded.value = true
  }
}

async function fetchAgentAssets() {
  const sequence = ++agentAssetsLoadSequence
  const scope = assetScope.value
  agentAssetsLoaded.value = false
  agentAssetsError.value = ''
  try {
    const assets = await api.get<AgentAssetsResponse>(`/api/agent-assets${scope}`)
    if (sequence === agentAssetsLoadSequence && scope === assetScope.value) {
      const inventory = readAssetInventory(assets)
      agentAssets.value = {
        health: assets.health,
        subagents: readAssetList(inventory, 'subagents'),
        commands: readAssetList(inventory, 'commands'),
      }
    }
  } catch (e) {
    if (sequence === agentAssetsLoadSequence && scope === assetScope.value) {
      agentAssetsError.value = `Failed to load workspace assets: ${errorMessage(e)}`
    }
  } finally {
    if (sequence === agentAssetsLoadSequence && scope === assetScope.value) agentAssetsLoaded.value = true
  }
}

const stockSkills = computed(() => skillsInventory.value.filter(skill => skill.label === 'stock'))
const customSkills = computed(() => skillsInventory.value.filter(skill => skill.label === 'custom'))

const subagentAssets = computed(() => agentAssets.value?.subagents ?? [])
const commandAssets = computed(() => agentAssets.value?.commands ?? [])

function agentAssetListError(field: AgentAssetList): string {
  if (agentAssetsError.value) return agentAssetsError.value
  return agentAssets.value?.[field] === null ? `Failed to load workspace assets: Invalid ${field} list.` : ''
}

// The Extensions page's jump bar: one pill per section, with its count once
// that section's list has loaded (null while loading or after a failed read).
const extensionJump = computed(() => {
  const counts: Record<ExtensionSectionId, number | null> = {
    skills: skillsLoaded.value && !skillsError.value ? customSkills.value.length + stockSkills.value.length : null,
    subagents: agentAssetsLoaded.value && !agentAssetListError('subagents') ? subagentAssets.value.length : null,
    commands: agentAssetsLoaded.value && !agentAssetListError('commands') ? commandAssets.value.length : null,
    mcp: providerKeysLoaded.value && providerKeys.value?.connections
      ? Object.values(providerKeys.value.connections).filter(conn => conn.mcp_command).length
      : null,
  }
  return EXTENSION_SECTIONS.map(section => ({ ...section, count: counts[section.id] }))
})

function openExtensionSection(id: ExtensionSectionId): void {
  const hash = `#${id}`
  if (route.hash !== hash) {
    jumpHash = hash
    void router.replace({ path: route.path, query: route.query, hash })
  }
  scrollToSection(id)
}

const workspaceHealth = computed(() => housekeeping.health)
const workspaceHealthLabel = computed(() => {
  if (housekeeping.healthReport.status === 'checking') return t('Checking…')
  if (housekeeping.healthReport.status === 'stale') return t('Last known report')
  if (!workspaceHealth.value) return t('Unavailable')
  if (workspaceHealth.value.status === 'ok') return t('Healthy')
  if (workspaceHealth.value.status === 'error') return t('Issues found')
  return workspaceHealth.value.status === 'warn' ? t('Needs attention') : t('Not reported')
})
const prioritizedHealthChecks = computed(() => {
  const checks = workspaceHealth.value?.checks || []
  const rank: Record<string, number> = { error: 0, warn: 1 }
  return [...checks]
    .filter(check => check.status === 'error' || check.status === 'warn')
    .sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3))
})

function healthBadgeClass(status: string): string {
  if (status === 'ok') return 'badge--success'
  if (status === 'warn') return 'badge--warn'
  if (status === 'error') return 'badge--error'
  return 'badge--muted'
}

const showAddSubagent = ref(false)
const newSubagentName = ref('')
const newSubagentDescription = ref('')
const newSubagentPrompt = ref('')
const addingSubagent = ref(false)
const addSubagentResult = ref('')
const addSubagentError = ref(false)
const editingSubagent = ref<string | null>(null)
const editSubagentDescription = ref('')
const editSubagentContent = ref('')
const savingSubagent = ref<string | null>(null)

const showAddCommand = ref(false)
const newCommandName = ref('')
const newCommandDescription = ref('')
const newCommandArgumentHint = ref('')
const newCommandPrompt = ref('')
const addingCommand = ref(false)
const addCommandResult = ref('')
const addCommandError = ref(false)
const editingCommand = ref<string | null>(null)
const editCommandDescription = ref('')
const editCommandArgumentHint = ref('')
const editCommandContent = ref('')
const savingCommand = ref<string | null>(null)
const assetLifecycleResult = ref('')
const assetLifecycleError = ref(false)

function resetSubagentForm(clearResult = true) {
  newSubagentName.value = ''
  newSubagentDescription.value = ''
  newSubagentPrompt.value = ''
  if (clearResult) {
    addSubagentResult.value = ''
    addSubagentError.value = false
  }
}

function resetCommandForm(clearResult = true) {
  newCommandName.value = ''
  newCommandDescription.value = ''
  newCommandArgumentHint.value = ''
  newCommandPrompt.value = ''
  if (clearResult) {
    addCommandResult.value = ''
    addCommandError.value = false
  }
}

function bodyWithoutFrontmatter(content: string): string {
  if (content.startsWith('---')) {
    const parts = content.split('---')
    if (parts.length >= 3) {
      return parts.slice(2).join('---').trim()
    }
  }
  return content.trim()
}

function toggleAddSubagent() {
  showAddSubagent.value = !showAddSubagent.value
  resetSubagentForm()
}

function toggleAddCommand() {
  showAddCommand.value = !showAddCommand.value
  resetCommandForm()
}

async function addSubagent() {
  if (!newSubagentName.value.trim() || !newSubagentDescription.value.trim() || !newSubagentPrompt.value.trim()) return
  addingSubagent.value = true
  addSubagentResult.value = 'Creating subagent...'
  addSubagentError.value = false
  try {
    const res = await api.post<CreatedAgentAssetResponse<SubagentAsset>>('/api/agent-assets/subagents', {
      workspace: projectStore.activeWorkspace,
      name: newSubagentName.value.trim(),
      description: newSubagentDescription.value.trim(),
      prompt: newSubagentPrompt.value.trim(),
    })
    addSubagentResult.value = ''
    notifySaved(`Created ${res.path}`, 'Subagent')
    resetSubagentForm(false)
    showAddSubagent.value = false
    await fetchAgentAssets()
  } catch (e) {
    addSubagentError.value = true
    addSubagentResult.value = `Error: ${errorMessage(e)}`
  } finally {
    addingSubagent.value = false
  }
}

async function addCommand() {
  if (!newCommandName.value.trim() || !newCommandDescription.value.trim() || !newCommandPrompt.value.trim()) return
  addingCommand.value = true
  addCommandResult.value = 'Creating command...'
  addCommandError.value = false
  try {
    const res = await api.post<CreatedAgentAssetResponse<CommandAsset>>('/api/agent-assets/commands', {
      workspace: projectStore.activeWorkspace,
      name: newCommandName.value.trim(),
      description: newCommandDescription.value.trim(),
      argument_hint: newCommandArgumentHint.value.trim(),
      prompt: newCommandPrompt.value.trim(),
    })
    addCommandResult.value = ''
    notifySaved(`Created ${res.path}`, 'Command')
    resetCommandForm(false)
    showAddCommand.value = false
    await Promise.all([fetchAgentAssets(), fetchCommands()])
  } catch (e) {
    addCommandError.value = true
    addCommandResult.value = `Error: ${errorMessage(e)}`
  } finally {
    addingCommand.value = false
  }
}

// Row-level Edit: open the row and its editor in one step.
function openSubagentEditor(agent: SubagentAsset) {
  expandedSubagents.value[`${agent.source}:${agent.name}:${agent.path}`] = true
  startEditSubagent(agent)
}

function startEditSubagent(agent: SubagentAsset) {
  if (!agent.editable) return
  editingSubagent.value = agent.name
  editSubagentDescription.value = agent.description || ''
  editSubagentContent.value = bodyWithoutFrontmatter(agent.content || '')
  assetLifecycleResult.value = ''
  assetLifecycleError.value = false
}

function cancelEditSubagent() {
  editingSubagent.value = null
  editSubagentDescription.value = ''
  editSubagentContent.value = ''
}

async function saveSubagent(agent: SubagentAsset) {
  if (!agent.editable || !editingSubagent.value) return
  savingSubagent.value = agent.name
  assetLifecycleResult.value = 'Saving subagent...'
  assetLifecycleError.value = false
  try {
    await api.patch<CreatedAgentAssetResponse<SubagentAsset>>(`/api/agent-assets/subagents/${encodeURIComponent(agent.name)}`, {
      workspace: projectStore.activeWorkspace,
      description: editSubagentDescription.value.trim(),
      content: editSubagentContent.value.trim(),
    })
    assetLifecycleResult.value = ''
    notifySaved(`Saved ${agent.name}. Restart or sync Claude Code sessions to pick it up.`, 'Subagent')
    cancelEditSubagent()
    await fetchAgentAssets()
  } catch (e) {
    assetLifecycleError.value = true
    assetLifecycleResult.value = `Error: ${errorMessage(e)}`
  } finally {
    savingSubagent.value = null
  }
}

async function deleteSubagent(agent: SubagentAsset) {
  if (!agent.editable) return
  if (!await askConfirm(`Delete custom subagent "${agent.name}"?`, {
    title: t('Delete subagent'),
    confirmLabel: t('Delete subagent'),
    destructive: true,
  })) return
  savingSubagent.value = agent.name
  assetLifecycleResult.value = 'Deleting subagent...'
  assetLifecycleError.value = false
  try {
    await api.del(`/api/agent-assets/subagents/${encodeURIComponent(agent.name)}${assetScope.value}`)
    assetLifecycleResult.value = ''
    notifySaved(`Deleted ${agent.name}. Restart or sync Claude Code sessions to pick it up.`, 'Subagent')
    if (editingSubagent.value === agent.name) cancelEditSubagent()
    await fetchAgentAssets()
  } catch (e) {
    assetLifecycleError.value = true
    assetLifecycleResult.value = `Error: ${errorMessage(e)}`
  } finally {
    savingSubagent.value = null
  }
}

function openCommandEditor(command: CommandAsset) {
  expandedCommands.value[commandKey(command)] = true
  startEditCommand(command)
}

function startEditCommand(command: CommandAsset) {
  if (!command.editable) return
  editingCommand.value = command.name
  editCommandDescription.value = command.description || ''
  editCommandArgumentHint.value = command.argument_hint || ''
  editCommandContent.value = bodyWithoutFrontmatter(command.content || '')
  assetLifecycleResult.value = ''
  assetLifecycleError.value = false
}

function cancelEditCommand() {
  editingCommand.value = null
  editCommandDescription.value = ''
  editCommandArgumentHint.value = ''
  editCommandContent.value = ''
}

async function saveCommand(command: CommandAsset) {
  if (!command.editable || !editingCommand.value) return
  savingCommand.value = command.name
  assetLifecycleResult.value = 'Saving command...'
  assetLifecycleError.value = false
  try {
    await api.patch<CreatedAgentAssetResponse<CommandAsset>>(`/api/agent-assets/commands/${encodeURIComponent(command.name)}`, {
      workspace: projectStore.activeWorkspace,
      description: editCommandDescription.value.trim(),
      argument_hint: editCommandArgumentHint.value.trim(),
      content: editCommandContent.value.trim(),
    })
    assetLifecycleResult.value = ''
    notifySaved(`Saved /${command.name}. Restart or sync Claude Code sessions to pick it up.`, 'Command')
    cancelEditCommand()
    await Promise.all([fetchAgentAssets(), fetchCommands()])
  } catch (e) {
    assetLifecycleError.value = true
    assetLifecycleResult.value = `Error: ${errorMessage(e)}`
  } finally {
    savingCommand.value = null
  }
}

async function deleteCommand(command: CommandAsset) {
  if (!command.editable) return
  if (!await askConfirm(`Delete custom command "/${command.name}"?`, {
    title: t('Delete command'),
    confirmLabel: t('Delete command'),
    destructive: true,
  })) return
  savingCommand.value = command.name
  assetLifecycleResult.value = 'Deleting command...'
  assetLifecycleError.value = false
  try {
    await api.del(`/api/agent-assets/commands/${encodeURIComponent(command.name)}${assetScope.value}`)
    assetLifecycleResult.value = ''
    notifySaved(`Deleted /${command.name}. Restart or sync Claude Code sessions to pick it up.`, 'Command')
    if (editingCommand.value === command.name) cancelEditCommand()
    await Promise.all([fetchAgentAssets(), fetchCommands()])
  } catch (e) {
    assetLifecycleError.value = true
    assetLifecycleResult.value = `Error: ${errorMessage(e)}`
  } finally {
    savingCommand.value = null
  }
}

const showAddSkill = ref(false)
const addingSkill = ref(false)
const addSkillResult = ref('')
const addSkillError = ref(false)
const skillZipFile = ref<File | null>(null)
const skillZipFileName = ref('')
const skillZipInput = ref<HTMLInputElement | null>(null)

function toggleAddSkill() {
  showAddSkill.value = !showAddSkill.value
  addSkillResult.value = ''
  addSkillError.value = false
  skillZipFile.value = null
  skillZipFileName.value = ''
}

function triggerSkillZipPicker() {
  skillZipInput.value?.click()
}

function onSkillZipSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] || null
  skillZipFile.value = file
  skillZipFileName.value = file ? file.name : ''
  addSkillResult.value = ''
  addSkillError.value = false
}

async function uploadSkillZip() {
  if (!skillZipFile.value) return
  addingSkill.value = true
  addSkillResult.value = 'Uploading...'
  addSkillError.value = false
  try {
    const form = new FormData()
    form.append('file', skillZipFile.value)
    form.append('workspace', projectStore.activeWorkspace)
    const res = await api.postForm<{ ok: boolean; name?: string; message?: string; error?: string }>('/api/skills/import', form)
    if (res.ok) {
      addSkillResult.value = ''
      notifySaved(res.message || `Skill ${res.name} added — available to all operators after next sync.`, 'Skills')
      skillZipFile.value = null
      skillZipFileName.value = ''
      if (skillZipInput.value) skillZipInput.value.value = ''
      showAddSkill.value = false
      await fetchSkills()
    } else {
      addSkillError.value = true
      addSkillResult.value = res.error || 'Failed to add skill.'
    }
  } catch (e) {
    addSkillError.value = true
    addSkillResult.value = `Error: ${errorMessage(e)}`
  } finally {
    addingSkill.value = false
  }
}

const ASSET_CHAT_PROMPTS = {
  skill: {
    title: 'New Custom Skill',
    prompt: 'I want to create a new custom skill. Please guide me through writing a new skill (creating the SKILL.md under the skills/ directory).',
  },
  subagent: {
    title: 'New Subagent',
    prompt: 'I want to create a new shared subagent. Please guide me through writing its definition under the subagents/ directory.',
  },
  command: {
    title: 'New Slash Command',
    prompt: 'I want to create a new shared slash command. Please guide me through writing it under the commands/ directory.',
  },
  mcp: {
    title: 'Add an MCP server',
    prompt: 'Add an MCP server to this workspace. Ask me which server and its URL, run the CLI command for the provider I use, help me sign in, then reload this chat.',
  },
} as const

function createSkillViaChat() {
  return createAssetViaChat('skill')
}

async function createAssetViaChat(kind: keyof typeof ASSET_CHAT_PROMPTS) {
  const activeProj = projectStore.activeProject
  let projectId = activeProj?.project_id
  if (!projectId) {
    projectId = projectStore.workspaceProjects[0]?.project_id
  }
  if (!projectId) {
    projectId = projectStore.projects[0]?.project_id
  }
  if (!projectId) {
    notifySaved('Create a project first, then start the chat.', 'No project yet')
    return
  }

  try {
    const chat = await projectStore.createChat(projectId, ASSET_CHAT_PROMPTS[kind].title)
    if (chat) {
      projectStore.sendMessage(chat.chat_id, ASSET_CHAT_PROMPTS[kind].prompt)
    }
  } catch (e) {
    notifyFailed('Could not start chat', errorMessage(e))
  }
}


// ── Workspace settings (Overview and All workspaces) ───────────────────────────────────
// Transient success feedback. Routes through the app-wide in-app toast (the
// same auto-dismissing popup used for routine/chat notifications) instead of
// leaving persistent inline text under the form.
function notifySaved(body: string, title = 'settings') {
  projectStore.pushToast({ chat_id: '', title, body })
}

// The failure sibling of notifySaved. Error toasts persist until dismissed and
// can seed a fix chat from `detail`.
function notifyFailed(title: string, detail: string) {
  projectStore.pushErrorToast(title, detail)
}

// The workspace registry, its editor state and actions live in a composable so
// the workspace pages share one load and one set of drafts.
const workspaceAdmin = useWorkspaceAdmin({
  notifySaved,
  notifyFailed,
})
const {
  workspacesLoaded,
  showNewWorkspace,
  workspaceLinkStatus,
  fetchWorkspacesList,
  fetchArchivedWorkspaces,
} = workspaceAdmin
const currentWorkspaceLabel = computed(() => projectStore.activeWorkspace ? workspaceLabel(projectStore.activeWorkspace) : t('Not selected'))
const workspaceActiveCount = computed(() => {
  if (workspaceAdmin.workspacesError.value) return t('Unavailable')
  if (!workspacesLoaded.value) return 'Checking…'
  if (workspaceAdmin.workspaceRegistryStale.value) return t('Needs refresh')
  return workspaceAdmin.workspaceForms.value.length
})
const workspaceArchivedCount = computed(() => {
  if (workspaceAdmin.archivedLoadError.value) return t('Unavailable')
  return workspaceAdmin.archivedLoading.value ? 'Checking…' : workspaceAdmin.archivedWorkspaces.value.length
})
// #new-workspace (the sidebar's New workspace) opens the form in the list.
watch(
  () => [route.hash, currentTab.value, workspacesLoaded.value] as const,
  ([hash, tab, loaded]) => {
    if (hash !== '#new-workspace' || tab !== 'workspace') return
    showNewWorkspace.value = true
    // The form renders once the list has loaded, so wait for that to focus it.
    if (!loaded) return
    void nextTick(() => {
      document.querySelector('.workspace-card--new')?.scrollIntoView?.({ block: 'start' })
      document.querySelector<HTMLInputElement>('.workspace-card--new input')?.focus()
    })
  },
  { immediate: true },
)
const workspaceModelsError = ref('')
watch(
  () => taskStore.uncertainModelProviders.join('\0'),
  (current, previous) => {
    const uncertain = current ? current.split('\0') : []
    const prior = previous ? previous.split('\0') : []
    const added = uncertain.filter(provider => !prior.includes(provider))
    const removed = prior.filter(provider => !uncertain.includes(provider))
    settingsModelEpoch++
    if (workspaceModels.value && added.length) {
      workspaceModels.value = withoutProviderCatalogs(workspaceModels.value, added)
    }
    workspaceModelsError.value = uncertain.length
      ? `Model availability is uncertain for ${uncertain.join(', ')}. Verify provider status before refreshing.`
      : ''
    if (removed.length && !providerActionInProgress && currentTab.value === 'providers') {
      void fetchWorkspaceModels()
    }
  },
  { flush: 'sync' },
)

// One row "..." menu open at a time, keyed by row. Esc closes it here and
// marks the press handled: ChatLayout's window Esc handler leaves Settings
// unless the event was already handled, and Reka's own window listener is
// registered later, too late to mark it.
const settingsMenu = ref<string | null>(null)

function setSettingsMenu(key: string, open: boolean): void {
  if (open) settingsMenu.value = key
  else if (settingsMenu.value === key) settingsMenu.value = null
}

function closeSettingsMenuOnEscape(event: KeyboardEvent): void {
  event.preventDefault()
  settingsMenu.value = null
}
provide(WORKSPACE_ADMIN_KEY, { ...workspaceAdmin, settingsMenu, setSettingsMenu, closeSettingsMenuOnEscape })

// The Overview page is the active workspace's editor. A #workspace-name link
// (Rename) focuses the Name field once the list is in.
watch(
  [() => route.hash, currentTab, workspacesLoaded],
  async ([hash, tab, loaded]) => {
    if (tab !== 'workspace' || !loaded) return
    await nextTick()
    if (hash === '#workspace-name') document.getElementById('workspace-name-input')?.focus()
  },
  { immediate: true },
)

// `force` bypasses the provider catalog caches, which costs a provider process
// spawn. Opening Settings is exactly the moment a user has just connected a
// provider elsewhere, so the tab does refresh -- but it renders from cache first
// and lets the forced fetch land after, rather than holding the page on it.
async function fetchWorkspaceModels(force = false, workspace = projectStore.activeWorkspace): Promise<'success' | 'error' | 'superseded'> {
  if (!workspace || workspace !== projectStore.activeWorkspace) return 'superseded'
  const generation = ++settingsModelEpoch
  const transition = workspaceTransition
  const current = () => providerViewAlive && generation === settingsModelEpoch
    && transition === workspaceTransition && workspace === projectStore.activeWorkspace
  const query = new URLSearchParams({ workspace })
  if (force) query.set('refresh', '1')
  try {
    const result = await api.get<ModelsResponse>(`/api/models?${query}`)
    if (!current()) return 'superseded'
    workspaceModels.value = withoutProviderCatalogs(result, taskStore.uncertainModelProviders)
    workspaceModelsError.value = taskStore.uncertainModelProviders.length
      ? `Model availability is uncertain for ${taskStore.uncertainModelProviders.join(', ')}. Verify provider status before refreshing.`
      : ''
    return 'success'
  } catch {
    if (!current()) return 'superseded'
    workspaceModelsError.value = workspaceModels.value
      ? 'Could not load model and effort options; showing stale options.'
      : 'Could not load model and effort options.'
    return 'error'
  }
}


// Each tab loads only the data its visible controls use. A completed or
// in-flight load is reused while this view stays mounted; workspace-scoped
// tabs get a separate load after switching roots.
const tabLoads = new Map<string, Promise<void>>()
const WORKSPACE_SCOPED_TABS = ['providers', 'extensions']
// The workspace list feeds the Workspace page and Providers. It loads once per
// registry revision, not once per page: a second load would rebuild the forms
// and drop the unsaved edits a user left on the Workspace page.
let workspaceListLoad: Promise<void> | null = null
function ensureWorkspaceList(): Promise<void> {
  workspaceListLoad ??= fetchWorkspacesList()
  return workspaceListLoad
}
function retryWorkspaceList(): void {
  workspaceListLoad = null
  void ensureWorkspaceList()
}
function loadSettingsTab(tab: string): Promise<void> {
  const scoped = WORKSPACE_SCOPED_TABS.includes(tab)
  const key = scoped ? `${tab}:${projectStore.activeWorkspace}` : tab
  const prior = tabLoads.get(key)
  if (prior) return prior
  let reads: Promise<unknown>[]
  switch (tab) {
    case 'home':
      reads = [fetchPackageStatus()]
      break
    case 'devices':
      // The password. SettingsDevices owns its own loads.
      reads = [fetchAuthSettings()]
      break
    case 'advanced':
      housekeeping.init()
      reads = [fetchLocalStatus(), fetchRoutines(), fetchWorkspaceMove()]
      break
    case 'providers':
      reads = [fetchRoutines(), fetchProviderKeys(), fetchWorkspaceModels(), ensureWorkspaceList()]
      break
    case 'workspace':
      housekeeping.init()
      reads = [ensureWorkspaceList(), fetchArchivedWorkspaces()]
      break
    case 'extensions':
      reads = [fetchSkills(), fetchCommands(), fetchAgentAssets(), fetchProviderKeys()]
      break
    default:
      reads = []
  }
  const request = Promise.all(reads).then(() => {})
  tabLoads.set(key, request)
  return request
}

// The workspace notice (a created workspace that could not be opened) is
// stale as soon as the user navigates.
watch(() => route.fullPath, () => { workspaceLinkStatus.value = '' })

onMounted(() => {
  loadAppearanceSettings()
  void loadSettingsTab(currentTab.value)
})
watch(currentTab, tab => { void loadSettingsTab(tab) })
watch(currentTab, tab => {
  if (tab === 'workspace') bodyEl.value?.scrollTo?.({ top: 0, behavior: 'auto' })
})

watch(() => projectStore.workspaceRegistryRevision, () => {
  workspaceAdmin.invalidateWorkspaceDraft()
  tabLoads.delete('workspace')
  for (const key of tabLoads.keys()) {
    if (key.startsWith('providers:')) tabLoads.delete(key)
  }
  workspaceListLoad = null
  if (['workspace', 'providers'].includes(currentTab.value)) {
    void loadSettingsTab(currentTab.value)
  }
}, { flush: 'sync' })

watch(
  () => {
    const form = workspaceAdmin.activeWorkspaceForm.value
    return !!form && workspaceAdmin.workspaceDirty(form)
  },
  (dirty, wasDirty) => { if (wasDirty && !dirty && workspaceAdmin.workspaceRegistryStale.value) retryWorkspaceList() },
)

watch(() => projectStore.activeWorkspace, () => {
  workspaceTransition++
  providerEpoch++
  settingsModelEpoch++
  workspaceModels.value = null
  workspaceModelsError.value = ''
  providerKeys.value = null
  providerKeysLoaded.value = false
  providerKeysError.value = ''
  providerConnectionPending.value = ''
  providerPendingOwner = null
  providerConnectionResult.value = ''
  invalidateProviderReads()
}, { flush: 'sync' })

watch(() => projectStore.activeWorkspace, () => {
  // "Settings ↑" and Create and open land at the top.
  if (currentTab.value === 'workspace') bodyEl.value?.scrollTo({ top: 0, behavior: 'auto' })
  agentAssetsLoadSequence++
  agentAssets.value = null
  agentAssetsLoaded.value = false
  agentAssetsError.value = ''
  // Asset refs hold one workspace's data, so invalidate cached scope keys:
  // returning to an earlier root must never show a different root's rows.
  for (const key of tabLoads.keys()) {
    if (key.includes(':')) tabLoads.delete(key)
  }
  if (WORKSPACE_SCOPED_TABS.includes(currentTab.value)) {
    void loadSettingsTab(currentTab.value)
  }
}, { flush: 'sync' })


async function doSnapshot(confirmWarnings = false) {
  actionPending.value = 'snapshot'
  actionResult.value = ''
  deploySteps.value = []
  try {
    const r = await api.post<{ message: string }>('/api/admin/snapshot', { confirm_warnings: confirmWarnings })
    actionResult.value = r.message
  } catch (e) {
    const blockers = errorPayloadList(e, 'blockers')
    const warnings = errorPayloadList(e, 'warnings')
    if (blockers) {
      notifyFailed('Snapshot blocked by secrets', blockers.join('\n'))
      actionResult.value = t('Blocked by secrets.')
    } else if (warnings) {
      if (await askConfirm(`Warnings found:\n\n${warnings.join('\n')}\n\nDo you want to proceed anyway?`, {
        title: t('Snapshot warnings'),
        confirmLabel: t('Proceed anyway'),
      })) {
        actionPending.value = null
        return doSnapshot(true)
      }
      actionResult.value = t('Cancelled by user due to warnings.')
    } else {
      actionResult.value = `Error: ${errorMessage(e)}`
    }
  }
  actionPending.value = null
}

// Show the full-screen restart overlay (App.vue), then wait for the server to
// come back before reloading. Used by any action that triggers a server
// restart (model installs, provider key changes, deploy) so the UI never
// lands on a half-booted server and shows a "Failed to fetch" error.
function restartAndReload(message: string) {
  projectStore.beginServerRestart(message)
}

async function doDeploy(confirmWarnings = false) {
  // Fail closed on unknown host state: with no status, restart_only reads as
  // false, and guessing deploy on a production Linux host would
  // snapshot/pull/rebuild an administrator-managed checkout. Re-check once;
  // if the host still cannot be identified, stop before touching either
  // endpoint.
  if (localStatus.value === null) {
    await fetchLocalStatus()
    if (localStatus.value === null) {
      actionResult.value = 'Could not determine the server type. Reload Settings and try again.'
      return
    }
  }
  const restartOnly = !!localStatus.value?.restart_only
  const confirmation = restartOnly
    ? t('Restart the installed server? Active chats will finish before it restarts.')
    : t('Restart? This will pull latest, rebuild, and restart.')
  let cardNote = ''
  try {
    cardNote = describeInterruptedCards((await api.get<{ restart_blockers: RestartBlocker[] }>('/api/admin/restart-blockers')).restart_blockers || [])
  } catch { /* best effort: confirmation text falls back */ }
  if (!confirmWarnings && !await askConfirm(cardNote ? `${confirmation}\n\n${cardNote}` : confirmation, {
    title: restartOnly ? t('Restart server') : t('Restart and redeploy'),
    confirmLabel: t('Restart'),
  })) return
  actionPending.value = 'deploy'
  actionResult.value = ''
  deploySteps.value = []
  try {
    const endpoint = restartOnly ? '/api/admin/restart' : '/api/admin/deploy'
    const r = await api.post<DeployResult>(endpoint, { confirm_warnings: confirmWarnings })
    deploySteps.value = r.steps
    if (r.ok) {
      actionResult.value = 'Restart complete. Waiting for server to come back, then reloading...'
      projectStore.beginServerRestart(restartOnly ? 'Waiting for active chats, then restarting Ciaobot…' : 'Deploy complete. Restarting Ciaobot…')
    } else {
      actionResult.value = t('Restart failed. See steps below.')
    }
  } catch (e) {
    const payload = errorPayload(e)
    const blockers = errorPayloadList(e, 'blockers')
    const warnings = errorPayloadList(e, 'warnings')
    if (Array.isArray(payload?.steps)) deploySteps.value = payload.steps
    if (blockers) {
      notifyFailed('Restart blocked by secrets', blockers.join('\n'))
      actionResult.value = t('Blocked by secrets.')
    } else if (warnings) {
      if (await askConfirm(`Warnings found:\n\n${warnings.join('\n')}\n\nDo you want to proceed anyway?`, {
        title: t('Deploy warnings'),
        confirmLabel: t('Proceed anyway'),
      })) {
        actionPending.value = null
        return doDeploy(true)
      }
      actionResult.value = t('Cancelled by user due to warnings.')
    } else if (deploySteps.value.some(s => !s.ok)) {
      // The failed-step cards below already show the step name and its full
      // output. Repeating the server's error string here rendered the same
      // failure twice: once as an unstyled truncated wall of red text, once in
      // the readable card. Keep the headline, drop the duplicate.
      actionResult.value = t('Restart failed. See steps below.')
    } else {
      actionResult.value = `Error: ${errorMessage(e, 'unknown error')}`
    }
  }
  actionPending.value = null
}

async function fixDeployErrorInChat() {
  let errorMsg = ''
  if (deploySteps.value.some(s => !s.ok)) {
    errorMsg = deploySteps.value
      .filter(s => !s.ok)
      .map(s => `Step: ${s.step}\nOutput:\n${s.output || 'No output'}`)
      .join('\n\n')
  } else {
    errorMsg = actionResult.value
  }

  const defaultWorkspace = projectStore.workspaceOptions[0]?.name || 'personal'

  if (projectStore.activeWorkspace !== defaultWorkspace) {
    if ((await projectStore.switchWorkspace(defaultWorkspace)) === false) return
  }

  let project = projectStore.projects.find(p => p.workspace === defaultWorkspace)
  if (!project) {
    try {
      project = await projectStore.createProject('General')
    } catch (e) {
      notifyFailed('Could not create project', errorMessage(e))
      return
    }
  }

  try {
    const chat = await projectStore.createChat(project.project_id, 'Deploy Fix')
    if (chat) {
      const prompt = `I encountered an error during deployment:\n\n${errorMsg}\n\nPlease help me fix this.`
      projectStore.sendMessage(chat.chat_id, prompt)
      const { router } = await import('../router')
      router.push(`/chat/${chat.chat_id}`)
    }
  } catch (e) {
    notifyFailed('Could not start chat', errorMessage(e))
  }
}

// ── Workspace git sync (current branch) ──────────────────────────────────
const localStatus = ref<LocalStatus | null>(null)
const advancedProgramLabel = computed(() => {
  if (!localStatus.value) return t('Unavailable')
  if (!localStatus.value.git_repo) return t('No Git checkout')
  return localStatus.value.dirty ? t('Local changes') : t('No local changes')
})
const advancedHostUpdateLabel = computed(() => {
  if (localStatus.value?.restart_only === true) return t('Restart only')
  if (localStatus.value?.restart_only === false) return t('Deploy from source')
  return 'Not reported'
})

async function fetchLocalStatus() {
  try {
    localStatus.value = await api.get<LocalStatus>('/api/local/status')
  } catch {
    /* leave null on failure */
  }
}

// ── PWA password (Settings → home) ─────────────────────────────────────
interface AuthSettings {
  password_configured: boolean
  on_host?: boolean
}

const authSettings = ref<AuthSettings | null>(null)
const authCurrentPassword = ref('')
const authCurrentPasswordError = ref('')
watch(authCurrentPassword, () => { authCurrentPasswordError.value = '' })
const authNewPassword = ref('')
const authSettingsSaving = ref(false)
const authSettingsResult = ref('')
const authSettingsError = ref(false)

// Protection is always on, so this card only changes the password. The server
// asks for the current one except from a browser on the computer running
// Ciaobot, which reports `on_host`.
const canSaveAuthSettings = computed(() => {
  if (!authSettings.value) return false
  if (!authNewPassword.value.trim()) return false
  if (!authSettings.value.on_host && !authCurrentPassword.value) return false
  return true
})

async function fetchAuthSettings() {
  try {
    authSettings.value = await api.get<AuthSettings>('/api/auth/settings')
  } catch {
    authSettings.value = null
  }
}

async function saveAuthSettings() {
  if (!authSettings.value || !canSaveAuthSettings.value) return
  authSettingsSaving.value = true
  authSettingsResult.value = ''
  authSettingsError.value = false
  authCurrentPasswordError.value = ''
  try {
    const body: Record<string, string> = { password: authNewPassword.value }
    if (!authSettings.value.on_host) body.current_password = authCurrentPassword.value
    const res = await api.post<AuthSettings & { ok?: boolean }>('/api/auth/settings', body)
    authSettings.value = {
      ...authSettings.value,
      password_configured: res.password_configured,
    }
    authCurrentPassword.value = ''
    authNewPassword.value = ''
    authSettingsResult.value = 'Password saved. Other devices have to log in again.'
  } catch (e) {
    const code = (e as { payload?: { code?: unknown } } | null)?.payload?.code
    if (code === 'wrong_current_password' || code === 'current_password_required' || code === 'rate_limited') {
      authCurrentPasswordError.value = code === 'wrong_current_password'
        ? 'Current password is incorrect.'
        : code === 'rate_limited'
          ? apiErrorMessage(e, 'Too many wrong attempts. Wait a few minutes and try again.')
          : 'Enter your current password.'
      authSettingsSaving.value = false
      await nextTick()
      document.getElementById('auth-current-password')?.focus()
      return
    }
    authSettingsError.value = true
    authSettingsResult.value = apiErrorMessage(e, 'Could not save password settings')
  }
  authSettingsSaving.value = false
}

async function localHandback(confirmWarnings = false) {
  if (!confirmWarnings && !await askConfirm(t('Sync changes with the remote repository?'), {
    title: t('Sync with remote'),
    confirmLabel: t('Sync with remote'),
  })) return

  actionPending.value = 'snapshot'
  actionResult.value = ''

  try {
    const r = await api.post<LocalHandbackResult>('/api/local/handback', { confirm_warnings: confirmWarnings })
    if (r?.ok === false) {
      actionResult.value = `${r.step}: ${r.error}`
    } else if (r?.merged === true) {
      actionResult.value = t('Synced with remote repository.')
    } else if (r?.conflict === true) {
      actionResult.value = 'Sync conflict — opened a chat to resolve it. Answer it, then Sync again.'
    }
    await fetchLocalStatus()
  } catch (e) {
    const blockers = errorPayloadList(e, 'blockers')
    const warnings = errorPayloadList(e, 'warnings')
    if (blockers) {
      notifyFailed('Sync blocked by secrets', blockers.join('\n'))
      actionResult.value = t('Blocked by secrets.')
    } else if (warnings) {
      if (await askConfirm(`Warnings found:\n\n${warnings.join('\n')}\n\nDo you want to proceed anyway?`, {
        title: t('Sync warnings'),
        confirmLabel: t('Proceed anyway'),
      })) {
        actionPending.value = null
        return localHandback(true)
      }
      actionResult.value = t('Cancelled by user due to warnings.')
    } else {
      actionResult.value = `Error: ${errorMessage(e, 'sync failed')}`
    }
  }
  actionPending.value = null
}

// The memory-backup panel holds no router, so this view opens its setup chat.
function openBackupSetupChat(chatId: string) {
  if (chatId) router.push(`/chat/${chatId}`)
}

// ── Package update ────────────────────────────────────────────────────────
const packageStatus = ref<PackageStatus | null>(null)
const installUpdateLabel = computed(() => {
  const status = packageStatus.value
  if (status?.error) return t('Check failed')
  if (status?.mode === 'bundled_app') return t('Via Ciaobot for Mac')
  if (status?.mode === 'installer') return t('Self-update unavailable')
  if (status?.update_available) return t('Update available')
  return status?.update_available === false && upToDate.value ? t('Up to date') : t('Not reported')
})
const packageLoading = ref(false)
const packageUpdating = ref(false)
const packageResult = ref('')
const showUpdatePanel = ref(false)
const changelogLoading = ref(false)
const changelog = ref<PackageChangelog>({ commits: [], compare_url: '', error: '' })

async function fetchPackageStatus() {
  packageLoading.value = true
  try {
    packageStatus.value = await api.get<PackageStatus>('/api/package/status')
  } catch {
    // best-effort
  } finally {
    packageLoading.value = false
  }
}

const updateTriggerEl = ref<HTMLButtonElement | null>(null)

async function openUpdatePanel() {
  if (showUpdatePanel.value || packageUpdating.value) return
  showUpdatePanel.value = true
  changelogLoading.value = true
  changelog.value = { commits: [], compare_url: '', error: '' }
  try {
    changelog.value = await api.get<PackageChangelog>('/api/package/changelog')
  } catch (e) {
    changelog.value = { commits: [], compare_url: '', error: errorMessage(e, 'unknown error') }
  } finally {
    changelogLoading.value = false
  }
}

async function doPackageUpdate() {
  if (packageUpdating.value) return
  packageUpdating.value = true
  packageResult.value = t('Updating Ciaobot and restarting...')
  let failed = false
  try {
    const res = await api.post<PackageUpdateResult>('/api/package/update')
    if (res.ok) {
      showUpdatePanel.value = false
      packageResult.value = ''
      await restartAndReload(t('Update complete. Restarting Ciaobot with the latest version…'))
    } else {
      failed = true
      packageResult.value = `Update failed: ${res.error || 'unknown error'}`
      await fetchPackageStatus()
    }
  } catch (e) {
    failed = true
    packageResult.value = `Update failed: ${errorMessage(e, 'unknown error')}`
    await fetchPackageStatus()
  } finally {
    packageUpdating.value = false
  }
  // The progress overlay has just unmounted and handed focus back where it
  // could. A failed run lands on the card's own button, so keyboard users are
  // where they were before the run started.
  if (failed) {
    await nextTick()
    updateTriggerEl.value?.focus()
  }
}

// The up-to-date state: the installed version is known to be the newest and
// nothing is in flight. A version check that never answered, or that answered
// with a rate limit, has said nothing about the installed version, so it is
// never up to date: "Up to date" over "Update check failed" would be the card
// asserting what it does not know.
const upToDate = computed(() => {
  const status = packageStatus.value
  if (!status || status.error || status.update_available) return false
  return !packageUpdating.value
})

// The compact Updates state is an up-to-date install whose copy is not needed.
// An engine that updates through the Mac app or the old installer always
// explains where its updates come from, so it is never collapsed.
const updatesCompact = computed(() => {
  if (!upToDate.value) return false
  return !['bundled_app', 'installer'].includes(packageStatus.value?.mode ?? '')
})

</script>

<style scoped>
.settings-pane {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  container-type: inline-size;
}

.pane-body {
  flex: 1;
  overflow-y: auto;
  padding: var(--space-6) 0 48px;
}

/* Give settings sections more space than the supporting rail windows. */
.settings-main {
  display: flex;
  flex-direction: column;
  gap: 36px;
}

.settings-rail {
  display: grid;
  gap: var(--space-4);
}

.settings-toc-item[aria-current="location"] .docked-row-title {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 0.2em;
}

.settings-guide-link {
  display: inline-flex;
  align-items: center;
  min-height: var(--touch);
  font-size: var(--text-sm);
}

/* One button size across every settings section: the standard secondary
   control. Header actions used to mix 44px primaries with compact chips,
   which is what made each card read as its own little app. */
.settings-main :deep(:is(.btn-primary, .btn-secondary, .btn-caution, .btn-small)) {
  min-height: 34px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.2;
}

@media (pointer: coarse) {
  .settings-main :deep(:is(.btn-primary, .btn-secondary, .btn-caution, .btn-small)) {
    min-height: var(--touch);
  }
}

.settings-main :deep(:is(.btn-primary, .btn-secondary, .btn-caution, .btn-small)) {
  white-space: nowrap;
}

.settings-status {
  color: var(--fg2);
  font-size: var(--text-sm);
  white-space: nowrap;
}

@container chat-pane (max-width: 940px) {
  .settings-toc-window { display: none; }
}
/* Open-source card with the star ask still live: the Ciaobot mark sits on the
   right, out of the prose's flow. Without the nudge the card has no class and
   no image renders, so plain cards are untouched. */
.open-source-card {
  position: relative;
}

.open-source-mark {
  position: absolute;
  right: var(--space-4);
  top: var(--space-4);
  width: 64px;
  height: 64px;
  color: var(--fg);
  opacity: 0.9;
  pointer-events: none;
}

/* Keep the title clear of the mark on narrow cards too. */
.open-source-card--with-mark .settings-card-header {
  padding-right: 84px;
}

.open-source-actions {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
  margin-top: var(--space-2);
}
.hint--spaced {
  margin-top: var(--space-2);
}
.muted-text {
  color: var(--fg2);
  font-size: var(--text-xs);
  font-weight: 400;
}
.loading {
  color: var(--fg2);
  font-size: var(--text-base);
}

.action-row--spaced {
  margin-top: var(--space-3);
}
.action-row--compact > button {
  flex: 0 1 auto;
  min-width: 190px;
}
.btn-secondary,
.btn-caution {
  min-height: var(--touch);
  padding: 10px 20px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg3);
  color: var(--fg);
  cursor: pointer;
  font-family: var(--font);
  font-size: calc(14px * var(--font-scale));
  font-weight: 600;
  transition: background 120ms var(--ease), border-color 120ms var(--ease), transform 120ms var(--ease);
}
.btn-secondary:hover { background: var(--border-strong); }
.btn-caution {
  color: var(--warning);
  border-color: color-mix(in srgb, var(--warning) 65%, var(--border));
  background: color-mix(in srgb, var(--warning) 8%, var(--bg3));
}
/* When paired with .btn-small, keep the compact size (scoped .btn-caution
   would otherwise outrank the global .btn-small padding). */
.btn-caution.btn-small {
  min-height: 0;
  padding: 6px 12px;
  font-size: var(--text-sm);
  font-weight: 500;
}
/* The global mobile rule gives .btn-small a 44px target; the compact caution
   variant above resets min-height and would otherwise drop below it. */
@media (max-width: 768px) {
  .btn-caution.btn-small { min-height: var(--touch); }
}
.btn-caution:hover { background: color-mix(in srgb, var(--warning) 15%, var(--bg3)); }
.btn-secondary:active,
.btn-caution:active { transform: scale(0.98); }
.btn-secondary:disabled,
.btn-caution:disabled { opacity: 0.5; cursor: not-allowed; transform: none; }

/* Router links used as buttons in card headers (e.g. "Open device settings"). */
a.btn-secondary {
  display: inline-flex;
  align-items: center;
  text-decoration: none;
}
.action-result--error {
  color: var(--error-text);
}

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

.health-row--warn {
  border-color: color-mix(in srgb, var(--warning) 42%, var(--border));
}

.health-row--error {
  border-color: color-mix(in srgb, var(--error) 48%, var(--border));
}

.health-dot {
  width: 9px;
  height: 9px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--success);
  flex: 0 0 auto;
}

.health-row--warn .health-dot {
  background: var(--warning);
}

.health-row--error .health-dot {
  background: var(--error);
}

.health-main {
  min-width: 0;
  flex: 1 1 auto;
}

.health-title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.health-title {
  font-weight: 700;
  color: var(--fg);
}

.health-path {
  min-width: 0;
  color: var(--fg2);
  font-family: var(--font-mono, var(--font));
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.deploy-steps {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
}

.deploy-step {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: var(--text-sm);
  padding: 4px 8px;
  border-radius: 4px;
  background: var(--bg);
}

.deploy-step.ok { color: var(--success); }
.deploy-step.fail { color: var(--error-text); }

.step-icon { font-size: var(--text-base); }

.step-output {
  color: var(--fg2);
  font-size: var(--text-xs);
  margin-left: auto;
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.deploy-step-error-output {
  margin: 6px 0 0 0;
  padding: 8px;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: 4px;
  font-family: monospace;
  font-size: var(--text-xs);
  color: var(--fg);
  white-space: pre-wrap;
  word-break: break-all;
  max-width: 100%;
  overflow-x: auto;
}

.status-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-right: 6px;
  vertical-align: middle;
}
.status-dot.online {
  background: #4caf50;
}
.status-dot.offline {
  background: var(--error);
}

.workspace-move-row {
  margin-top: var(--space-3);
}
.workspace-move-outcome {
  margin-top: var(--space-3);
}
.workspace-move-outcome--error {
  color: var(--error-text);
}
.workspace-root-path {
  display: block;
  margin-top: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm, 4px);
  background: color-mix(in srgb, var(--bg) 76%, transparent);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.setting-row--flush {
  border-top: 0;
  padding-top: 0;
}
.provider-connections {
  display: flex;
  flex-direction: column;
}
.provider-connections > .credential-row {
  padding-block: var(--space-4);
  border-top: 0;
  overflow-wrap: anywhere;
}
.provider-row-head { flex-wrap: wrap; justify-content: space-between; padding-block: 0; }
.provider-row-head > .set-row-main { flex: 1 1 12rem; }
/* Actions stay right-aligned in the head. On a narrow pane they drop to a line
   of their own, status at the start and the buttons at the end, never loose. */
.provider-connection-actions {
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-inline-start: auto;
}
.provider-overflow { width: var(--touch); height: var(--touch); }
.provider-verify-note { max-width: 70ch; color: var(--fg3); margin: 0 0 var(--space-2); }
@container (max-width: 480px) {
  .provider-connection-actions { flex: 1 1 100%; }
  .provider-connection-actions > .provider-state { margin-inline-end: auto; }
}
.provider-release-check { display: flex; flex-direction: column; gap: var(--space-2); }
.provider-release-note { margin: 0; }
.provider-release-command {
  display: block;
  min-width: 0;
  overflow-wrap: anywhere;
  font-family: var(--font-mono);
}
.provider-release-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.provider-release-failed { color: var(--fg3); }
.provider-connection-detail {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
  font-size: var(--text-sm);
}
.provider-connection-detail:empty { display: none; }
.provider-connection-detail > span + span::before {
  content: '·';
  margin-right: var(--space-2);
  color: var(--fg3);
}
.skill-add-note {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) 0;
  border-bottom: 1px dashed var(--border);
  margin-bottom: var(--space-3);
}
@container (max-width: 720px) {
  .pane-body {
    padding: var(--space-3);
  }
  .action-row--compact > button {
    flex: 1 1 100%;
    width: 100%;
  }
}

.skill-list--section {
  margin-bottom: var(--space-4);
}
.changelog-list {
  list-style: none;
  margin: var(--space-2) 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  max-height: 260px;
  overflow-y: auto;
}
.changelog-list li {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  line-height: 1.4;
}
.changelog-sha {
  flex: 0 0 auto;
  font-size: 0.85em;
  opacity: 0.7;
}
.changelog-subject {
  min-width: 0;
  word-break: break-word;
}
.asset-edit-panel {
  margin-bottom: 0;
}
.routine-textarea {
  width: 100%;
  max-width: none;
  min-width: 0;
  resize: vertical;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font: inherit;
  font-size: var(--text-sm);
  line-height: 1.45;
  padding: 9px 10px;
}
.routine-textarea:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 22%, transparent);
}
.inline-path-button {
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
  text-align: left;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.inline-path-button:hover {
  opacity: 0.85;
}
.asset-code-preview {
  max-height: 360px;
  margin: var(--space-2) 0 0;
  padding: var(--space-3);
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-size: var(--text-xs);
  line-height: 1.45;
  white-space: pre-wrap;
}
.subsection-title--spaced {
  margin-bottom: var(--space-2);
}
.skill-section--spaced {
  margin-top: var(--space-5);
}

/* The provider's defaults are indented hairline rows (.set-subrow) under its
   head, not a boxed grid of selects. */
.provider-inline-defaults {
  display: block;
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
/* Touch: the 20px glyph stays, inside a 44px hit area. */
@media (pointer: coarse) {
  .field-info summary {
    width: var(--touch);
    height: var(--touch);
    border: 0;
    background: none;
    position: relative;
    isolation: isolate;
  }
  .field-info[open] summary,
  .field-info summary:hover {
    border: 0;
    background: none;
  }
  /* The panel anchors to its label row, not to the glyph, so it opens inside the
     viewport wherever the glyph sits. Doubled class: the base .field-info-panel
     rule comes later in the file. */
  .settings-label-row { position: relative; }
  .field-info { position: static; }
  .field-info .field-info-panel {
    top: calc(100% - 6px);
    width: min(360px, 100%);
  }
  .field-info summary::before {
    content: '';
    position: absolute;
    inset: 12px;
    z-index: -1;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: var(--bg);
  }
  .field-info[open] summary::before,
  .field-info summary:hover::before {
    border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
    background: color-mix(in srgb, var(--accent) 8%, var(--bg));
  }
}
.field-info-panel {
  position: absolute;
  z-index: 30;
  top: calc(100% + 6px);
  left: 0;
  right: auto;
  width: min(360px, calc(100vw - 48px));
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
.field-info-panel a {
  color: var(--accent);
}
.settings-advanced {
  padding: var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--bg) 72%, transparent);
}
.settings-advanced summary {
  cursor: pointer;
  color: var(--fg2);
  font-size: var(--text-sm);
  font-weight: 600;
}
.settings-advanced[open] summary {
  margin-bottom: var(--space-2);
}

.command-name {
  color: var(--fg);
  font-size: var(--text-sm);
  font-weight: 700;
  white-space: nowrap;
}
.command-args {
  min-width: 0;
  color: var(--fg2);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.command-path {
  min-width: 0;
  color: var(--fg);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.font-scale-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: 0;
  width: 100%;
}
.font-scale-row {
  justify-content: flex-end;
}
.font-scale-row .btn-small {
  flex: 0 0 auto;
}
.font-scale-display {
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--fg);
  flex: 0 0 56px;
  text-align: center;
}

/* CLI inventory and advanced settings share a 44px disclosure target. */
:is(.provider-brings, .provider-advanced) > summary {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  color: var(--fg2);
  font-size: var(--text-sm);
  cursor: pointer;
  list-style: none;
}
:is(.provider-brings, .provider-advanced) > summary::-webkit-details-marker { display: none; }
/* inline-flex drops the native marker, so draw the disclosure caret. */
:is(.provider-brings, .provider-advanced) > summary::before {
  content: '';
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  margin: 0 2px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 120ms var(--ease);
}
:is(.provider-brings, .provider-advanced)[open] > summary::before { transform: rotate(45deg); }
@media (prefers-reduced-motion: reduce) {
  :is(.provider-brings, .provider-advanced) > summary::before { transition: none; }
}
/* /settings/providers scrolls here; keep the card clear of the pane header. */
#chat-providers, #install-app, #other-devices, #appearance, #password,
#skills, #subagents, #commands, #mcp { scroll-margin-top: var(--space-4); }
/* The Extensions jump bar: a pill per section with its count. Each is a real
   link to the section's anchor, with the 44px touch height. */
.extensions-jump {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin: 0 0 var(--space-4);
}
.extensions-jump-link {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  color: var(--fg2);
  font-size: var(--text-sm);
  text-decoration: none;
}
.extensions-jump-link:hover { color: var(--fg); background: var(--bg3); }
.extensions-jump-link[aria-current="location"] {
  border-color: var(--border-strong);
  background: var(--bg3);
  color: var(--fg);
}
.extensions-jump-count {
  color: var(--fg3);
  font-variant-numeric: tabular-nums;
}
:is(.provider-brings, .provider-advanced) > summary:hover { color: var(--fg); }
:is(.provider-brings, .provider-advanced) > summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.workspace-connectors-preview {
  grid-column: 1 / -1;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: var(--space-3);
  margin-top: var(--space-2);
}

.workspace-connectors-preview--disabled {
  background: var(--bg);
}

.ws-connectors-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--space-2);
}

.workspace-connector-pills {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.connector-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 12px;
  border: 1px solid var(--border);
  font-weight: 500;
}

.connector-pill--enabled {
  background: var(--bg);
  color: var(--fg);
  border-color: rgba(46, 160, 67, 0.4);
}

.connector-pill--enabled .pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background-color: #2ea44f;
}

</style>
