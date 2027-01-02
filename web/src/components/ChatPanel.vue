<template>
  <div ref="panelEl" class="chat-panel" data-rail-host :class="{ 'chat-panel--rail': railShown, 'chat-rise': riseOwned }" @dragover.prevent="onPanelDragOver" @dragleave="onPanelDragLeave" @drop.prevent="onPanelDrop" @click="handlePanelClick">
    <ComposerDropOverlay v-if="dragOver" ref="dropOverlay" :host="dropHostKind" :hover="hoverZone" />
    <InlineMentionDialog :detail="inlineMentions.detail.value" @close="inlineMentions.close" />

    <!-- Header. No page tag: the project context control below and the chat
         title already name this surface, so a "chat" marker beside them would
         repeat what the transcript underneath already says. This is also the
         most crowded header in the app, so the room goes to those two pieces
         and the action icons. -->
    <PaneHeader
      phone-overflow
      @open-sidebar="$emit('open-sidebar')"
    >
      <template #title>
        <div class="header-left">
          <div class="header-breadcrumb">
            <!-- The shared title row of an open item: close, then the rail or
                 the title. The close sits in the row so it shares the title's
                 vertical centre. -->
            <ItemTitleRow
              class="chat-title-row"
              :class="{ 'chat-title-row--rail': !editingTitle, 'chat-title-row--editing': editingTitle }"
              :rail="!editingTitle"
              :close-label="beside ? t('Close side chat') : t('Close chat')"
              @close="$emit('close')"
            >
              <DictationField v-if="editingTitle" :key="chat.chat_id" ref="titleDictation">
                <input
                  ref="titleInputEl"
                  class="title-input"
                  v-model="titleValue"
                  @keyup.enter="saveTitle"
                  @keydown.escape.stop.prevent="cancelEditTitle"
                  @blur="saveTitle"
                  @click.stop
                  autofocus
                />
              </DictationField>
              <TitleRail
                v-else
                ref="titleRailRef"
                class="title-rail"
                :items="headerItems"
                :activity="activityBadges"
                :group-label="t('Chats in this workspace')"
                :current-id="chat.chat_id"
                :busy="titleRail.switching.value"
                @select="onTitleRailSelect"
                @rename="startEditTitle"
                @lean="railLean = $event"
                @pull="emit('pull', $event)"
                @pull-end="(dy: number, v: number) => emit('pull-end', dy, v)"
              >
                <template #recent="{ close, headingId }">
                  <div class="current-chat-name">
                    <strong>{{ chat.title }}</strong>
                    <div>{{ project?.name }}</div>
                  </div>
                  <RecentChatList
                    :rows="switcherRows"
                    :chat-id="chat.chat_id"
                    :workspace="project?.workspace ?? ''"
                    :heading-id="headingId"
                    @select="id => { close(); void onTitleRailSelect(id) }"
                  />
                </template>
              </TitleRail>
            </ItemTitleRow>
          </div>
        </div>
      </template>
      <template #actions>
        <!-- On a narrow pane the Chat details opener sits here, beside Archive,
             so it never covers the transcript. On a wide pane it floats in the
             chat body instead (below). -->
        <button
          v-if="!isWidePane"
          ref="inspectorTrigger"
          type="button"
          class="btn-icon work-inspector-trigger work-inspector-trigger--header"
          :aria-expanded="inspectorOpen"
          :aria-controls="domId('chat-work-rail')"
          :aria-label="t('Show chat details')"
          :title="t('Show chat details')"
          @click="toggleWorkDetails"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><line x1="12" y1="11" x2="12" y2="16" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
        </button>
        <!-- Archive is the header's one action, so it gets words, not just a
             glyph. Chat details opens from the info tab and hides from its own heading. -->
        <button
          v-if="!chat.archived"
          type="button"
          class="btn-icon chat-archive-btn"
          :class="{ 'chat-archive-btn--icon': !isWidePane }"
          :title="t(ARCHIVE_ACTION_LABEL)"
          :aria-label="t(ARCHIVE_ACTION_LABEL)"
          @click="doArchive"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>
          <span class="chat-archive-label">{{ t('Archive') }}</span>
        </button>
        <!-- Phones and narrow desktop panes share the same action menu. -->
        <ChatHeaderMoreMenu
          ref="moreMenu"
          class="chat-more"
          :chat="chat"
          @details="toggleWorkDetails"
          @archive="doArchive"
          @rename="id => { if (id === chat.chat_id) startEditTitle() }"
        />
      </template>
    </PaneHeader>
    <!-- Narrow panes put the shared-pin opener here, under the header, so a pinned
         file never moves the header (it used to sit above it, under the status bar). -->
    <slot name="below-header" />

    <!-- Body: one page grid. The left column holds everything that belongs to
         the conversation (context bar, transcript, dock, composer) so they all
         share the header title's left edge; the rail on the right is Work
         details, shown in place on panes wide enough for it. -->
    <div class="chat-body">
    <!-- Chat details, when it is not showing: the rail is hidden on a wide
         pane, or the pane is too narrow for one and it opens as a drawer. -->
    <button
      v-if="isWidePane && !railShown"
      ref="inspectorTrigger"
      type="button"
      class="btn-icon work-inspector-trigger"
      :aria-expanded="false"
      :aria-controls="domId('chat-work-rail')"
      :aria-label="t('Show chat details')"
      :title="t('Show chat details')"
      @click="toggleWorkDetails"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><line x1="12" y1="11" x2="12" y2="16" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
    </button>
    <div
      ref="chatColumnEl"
      class="chat-column"
      data-rail-lean
      :class="railMotionClass(railLean, railArrival)"
      :style="railLeanStyle(railLean)"
      @animationend="e => { if (e.target === e.currentTarget) railArrival = 0 }"
    >
    <!-- What this chat is, when nothing else on the surface says it. A memory
         pass is an ordinary chat in a hidden project, so the transcript reads
         as a conversation that began mid-thought; this names the conversation
         it belongs to. Only when the Chat details rail is hidden — with the
         rail shown the same sentence sits at its top instead. -->
    <p v-if="memoryPassOrigin && !railShown && !inspectorOpen" class="chat-origin-note">
      <AppIcon class="chat-origin-note-icon" name="spark" :size="16" />
      <span>{{ t('Memory insight for') }} <button type="button" class="chat-origin-link" @click="openMemoryPassSource">{{ memoryPassOrigin.title }}</button>.</span>
    </p>

    <!-- Messages + comment sidebar -->
    <div class="chat-with-sidebar">
    <div class="messages" :class="{ 'messages--empty': !blockingHistoryLoad && transcriptEmpty && !inputText.trim() }" ref="messagesEl" :aria-busy="view.messageHistoryLoading" :style="{ overflowAnchor: isNearBottom ? 'none' : 'auto' }" @scroll.passive="checkScroll" @wheel.passive="onReaderWheel" @touchmove.passive="noteReaderScroll" @keydown="noteReaderScroll" @pointerdown="holdReaderPointer" @click="handleHighlightClick" @mouseover="onChatHighlightHover" @mouseout="onChatHighlightHoverOut">
      <!-- Selecting a message (click or Enter) outlines it and shows its
         actions, leaving the rest of the transcript readable; clicking the
         message again or pressing Esc puts it back. -->
      <div ref="messagesContentEl" class="messages-content" data-rail-column>
      <Transition name="history-loading">
        <!-- Placeholder for the transcript, in the transcript's own shape: a
             right-aligned user bubble, the left-aligned assistant bubbles with
             their accent edge, and a collapsed Activity row between them, all
             at the widths and radii the real rows use. The previous version
             was a single bordered card in the middle of the pane, so the
             reveal replaced one layout with a completely different one — the
             skeleton predicted nothing about what was coming. -->
        <div
          v-if="blockingHistoryLoad"
          class="history-skeleton-stack"
          role="status"
          aria-live="polite"
          :aria-label="t('Loading conversation')"
          aria-busy="true"
        >
          <div class="skel-msg skel-msg--assistant" aria-hidden="true">
            <span class="history-skeleton-line history-skeleton-line--long"></span>
            <span class="history-skeleton-line history-skeleton-line--medium"></span>
          </div>
          <div class="skel-msg skel-msg--user" aria-hidden="true">
            <span class="history-skeleton-line history-skeleton-line--wide"></span>
            <span class="history-skeleton-line history-skeleton-line--short"></span>
          </div>
          <div class="skel-trace" aria-hidden="true">
            <span class="skel-trace-chevron">&#9656;</span>
            <span class="history-skeleton-line history-skeleton-line--trace"></span>
          </div>
          <div class="skel-msg skel-msg--assistant" aria-hidden="true">
            <span class="history-skeleton-line history-skeleton-line--long"></span>
            <span class="history-skeleton-line history-skeleton-line--long"></span>
            <span class="history-skeleton-line history-skeleton-line--medium"></span>
            <span class="history-skeleton-line history-skeleton-line--short"></span>
          </div>
        </div>
      </Transition>
      <section
        v-if="!blockingHistoryLoad && transcriptEmpty && !view.isStreaming && chat.schedule_id && chat.last_error"
        class="chat-empty-state"
        :aria-labelledby="domId('chat-empty-title')"
      >
        <h2 :id="domId('chat-empty-title')">{{ t('Automation run failed') }}</h2>
        <p class="chat-empty-context">{{ chat.last_error }}</p>
        <router-link :to="`/schedules/${chat.schedule_id}`" class="chat-empty-automation">
          {{ t('Open automation') }}
        </router-link>
      </section>
      <p
        v-else-if="!blockingHistoryLoad && transcriptEmpty && !inputText.trim() && !replyPending && !hasRunningWork"
        class="chat-empty-state chat-empty-hint"
      >{{ t('Start with a request') }}</p>
      <!-- Settled turns render inside ChatTranscriptTurns so a streamed chunk or
           the live turn's clock tick, which re-render ChatPanel, skip them. -->
      <ChatTranscriptTurns v-if="!blockingHistoryLoad" :items="renderItems">
      <template #default="{ item, i }">
        <!-- Reasoning trace: intermediate assistant text + tool calls grouped.
             Rendering lives in ChatTurnActivity; ChatPanel keeps the open/closed
             map, the markdown cache and the file-viewer wiring. -->
        <ChatTurnActivity
          v-if="item.kind === 'trace'"
          :chat-id="props.chatId"
          :steps="item.steps"
          :outputs="item.outputs"
          :outputs-open="Boolean(openOutputs[i])"
          :outputs-id="domId(`outputs-${i}`)"
          :open="Boolean(openTraces[traceKeys[i]])"
          :working-preview="foldingTrace?.key === item.key ? foldingTrace.preview : undefined"
          :thinking-expanded="thinkingExpanded"
          :render-markdown="renderMarkdown"
          :render-activity-line="renderActivityLine"
          :duration-ms="turnDurationAfter(i)"
          @toggle="toggleTrace(traceKeys[i])"
          @reload-history="store.loadMessages(props.chatId, { background: true, refreshFrom: $event })"
          @toggle-thinking="toggleThinking"
          @body-click="onTraceBodyClick(traceKeys[i], $event)"
          @toggle-outputs="toggleOutputs(i)"
          @open-file="openFileCard"
          @expand-step="expandLazyStep"
        />
        <!-- A delegated chat's first message is the engine's prompt for the
             agent, so it reads as the task that was handed over, with the
             prompt itself one disclosure away. -->
        <div v-else-if="item.kind === 'user' && taskHandover && item.msg === taskHandover.msg" class="message-wrap task-handover-wrap">
          <TaskHandoverCard :handover="taskHandover.handover" :prompt="item.msg.content" :known-paths="knownFilePaths" />
        </div>
        <!-- A retry that failed again is said once, on the failure's own card. -->
        <template v-else-if="item.kind === 'user' && retryFailedAgain(i)"></template>
        <!-- A turn the engine wrote (a wake, an automation run, a resume, a webhook)
             or a request the user retried reads as a notice, not
             as something the reader typed. -->
        <div
          v-else-if="item.kind === 'user' && injectedPrompts.get(item.msg)"
          class="message-wrap injected-prompt-wrap"
          :data-msg-id="item.msg.timestamp ? `msg-${item.msg.timestamp}` : `msg-user-${i}`"
          :data-msg-index="i"
          data-msg-role="user"
        >
          <InjectedPromptCard
            :prompt="injectedPrompts.get(item.msg)!"
            :raw="item.msg.content"
            :timestamp="item.msg.timestamp"
            :chat-title="chat.title"
            :schedule="injectedSchedule"
            :known-paths="knownFilePaths"
          />
        </div>
        <!-- User message -->
        <div v-else-if="item.kind === 'user'" class="message-wrap user">
          <div class="message-row">
            <div class="message user" @vue:mounted="onUserBubbleMounted(item.msg, $event.el)" :data-send-id="item.msg.send_id" :data-turn-index="item.msg.turn_index" :data-msg-id="item.msg.timestamp ? `msg-${item.msg.timestamp}` : `msg-user-${i}`" :data-msg-index="i" data-msg-role="user">
              <div class="message-content">
                <!-- Sent images stay chips, as they were in the composer: a
                     thumbnail plus the "Image N" the prompt refers to. Click
                     opens the full image in the viewer. -->
                <div v-if="item.msg.images?.length || userAttachments(item.msg.content).length"
                     class="message-attachments" role="group" :aria-label="t('Attached files')">
                  <button
                    v-for="(img, ii) in item.msg.images"
                    :key="img"
                    type="button"
                    class="message-image-link"
                    :aria-label="t('Open image {n}').replace('{n}', String(ii + 1))"
                    :title="t('Open image')"
                    @click="openMessageImage(img, $event)"
                  >
                    <img :src="img.startsWith('data:') ? img : `/api/images/${img}`" alt="" aria-hidden="true" class="message-image" />
                    <span class="message-image-label">Image {{ ii + 1 }}</span>
                  </button>
                  <span v-for="(f, fi) in userAttachments(item.msg.content)" :key="fi" class="message-file" :title="f.path || f.name">
                    <AppIcon class="message-file-icon" name="doc" :size="14" />
                    <span class="message-file-name">
                      <span v-for="(part, index) in f.name.split(/(?=\.[a-z0-9]{1,10}$)/i)" :key="index">{{ part }}</span>
                    </span>
                  </span>
                </div>
                <div class="message-body" v-chat-mentions v-html="renderUserMessage(userText(item.msg.content))"></div>
              </div>
              <!-- An automation's tick, not something the reader typed.
                   Without this the two are indistinguishable in the
                   transcript. -->
              <div v-if="item.msg.unattended && !item.msg.origin" class="message-meta">
                <span
                  class="unattended-mark"
                  :title="t('Sent automatically by an automation')"
                >&#10227; {{ t('auto') }}</span>
              </div>
            </div>
            <!-- Copy and the send time for a request, under the bubble and in
                 the flow, so a 44px touch target cannot reach into the turn
                 below. The row always takes its height and only fades in on
                 hover or focus, so revealing it never reflows the transcript. -->
            <div v-if="item.msg.content?.trim() || item.msg.timestamp" class="message-actions">
              <span v-if="item.msg.timestamp" class="message-meta">{{ formatTime(item.msg.timestamp) }}</span>
              <template v-if="item.msg.content?.trim()">
              <button
                type="button"
                class="message-action-btn"
                :title="copiedMessageKey === `user-${i}` ? t('Copied') : t('Copy')"
                :aria-label="copiedMessageKey === `user-${i}` ? t('Copied') : t('Copy message')"
                @click="copyMessageText(item.msg.content, `user-${i}`)"
              >
                <svg v-if="copiedMessageKey === `user-${i}`" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
                <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg>
                <span>{{ copiedMessageKey === `user-${i}` ? t('Copied') : t('Copy') }}</span>
              </button>
              </template>
            </div>
          </div>
        </div>
        <!-- The failure a pending retry already carries: the retry card below
             draws it once, with the next try and the actions. -->
        <template v-else-if="i === retryCoveredIdx" />
        <!-- A failed turn: the compact notice card, never a bubble. Both an
             assistant error and an `Error:` system row land here. The resend
             actions give way once any later item exists; see errorBubbleAction. -->
        <div
          v-else-if="(item.kind === 'assistant' && item.msg.is_error) || (item.kind === 'system' && isErrorMsg(item.msg.content))"
          class="message-wrap injected-prompt-wrap"
          :data-msg-id="item.msg.timestamp ? `msg-${item.msg.timestamp}` : `msg-err-${i}`"
          :data-msg-index="i"
          :data-msg-role="item.kind"
        >
          <InjectedPromptCard
            :prompt="errorNoticePrompt(item.msg.content, retryFailedFrom(i))"
            :raw="item.msg.content"
            :timestamp="item.msg.timestamp"
            :chat-title="chat.title"
            :known-paths="knownFilePaths"
          >
            <template v-if="errorHasActions(i, item.msg.content)" #actions>
              <div class="error-actions">
                <button
                  v-if="!hasPendingRetry && lastUserBefore(i) && !hasLaterItem(i)"
                  class="retry-btn"
                  :disabled="!recoveryForError(i) || view.isStreaming || retrySubmitting || store.recoveryInFlight.has(chat.chat_id)"
                  :title="retryBlockedReason(i) || undefined"
                  @click="retryFromError(i)"
                >{{ t('Retry') }}</button>
                <ChatProviderLogin
                  v-if="errorBubbleAction(i, item.msg.content) === 'sign-in'"
                  :key="[chat.chat_id, chat.provider, chat.model, item.msg.timestamp, chat.failure_id].join(':')"
                  :chat-id="chat.chat_id"
                  :provider="chat.provider"
                  :model="chat.model"
                />
                <!-- See errorBubbleAction for which fix a known error gets. -->
                <button
                  v-if="errorBubbleAction(i, item.msg.content) === 'retry-hourly'"
                  class="retry-btn fix-btn"
                  :disabled="!recoveryForError(i) || view.isStreaming"
                  @click="retryHourlyFromError(i)"
                >{{ t('Retry every hour') }}</button>
                <button
                  v-else-if="errorBubbleAction(i, item.msg.content) === 'switch-model'"
                  class="retry-btn fix-btn"
                  :disabled="view.isStreaming || !recoveryForError(i)"
                  @click="openRecoveryPicker(i)"
                >{{ t('Switch model') }}</button>
                <button
                  v-else-if="errorBubbleAction(i, item.msg.content) === 'fix'"
                  class="retry-btn fix-btn"
                  @click="openFixChat(i)"
                >{{ t('Fix this error') }}</button>
              </div>
              <p v-if="!hasPendingRetry && lastUserBefore(i) && !hasLaterItem(i)" class="retry-note">{{ retryNote(i) }}</p>
              <ProviderSignInHint
                v-if="!hasPendingRetry && isProviderAuthError(item.msg.content) && lastUserBefore(i) && !hasLaterItem(i) && !chat.archived"
                :provider="chat.provider"
                :action-label="t('Retry')"
                :action-disabled="view.isStreaming || !recoveryForError(i)"
                :chat-id="chat.chat_id"
                @action="retryFromError(i)"
              />
            </template>
          </InjectedPromptCard>
        </div>
        <!-- Final assistant message -->
        <div v-else-if="item.kind === 'assistant'" class="message-wrap assistant">
          <div class="message-row">
            <div class="message assistant" :data-msg-id="item.msg.timestamp ? `msg-${item.msg.timestamp}` : `msg-asst-${i}`" :data-msg-index="i" data-msg-role="assistant">
              <div v-first-text="item.msg[localPaint]" class="message-content" v-html="renderAssistantMarkdown(item.msg.content)"></div>
            </div>
            <!-- The reply's own footer: Outputs, Copy, Fork, and the turn's
                 facts. The row always takes its height; Copy, Fork and the
                 facts fade in on hover or focus (always shown on touch), so
                 revealing them never reflows the transcript. -->
            <div v-if="item.msg.content?.trim() || item.meta || item.outputs?.length" class="message-actions">
              <!-- Outputs: collapsed by default, same disclosure shape as the
                   Activity summary (native button, chevron, aria-expanded).
                   It leads the footer row, always visible, and its list
                   opens on a line of its own under the whole row. -->
              <div v-if="item.outputs?.length" class="answer-outputs answer-outputs--footer">
                <button
                  type="button"
                  class="outputs-summary"
                  :aria-expanded="Boolean(openOutputs[i])"
                  :aria-controls="domId(`outputs-${i}`)"
                  @click.stop="toggleOutputs(i)"
                >
                  <span class="outputs-chevron" aria-hidden="true">{{ openOutputs[i] ? '▾' : '▸' }}</span>
                  <span class="outputs-label">{{ t('Outputs') }}</span>
                  <span class="outputs-count">&middot; {{ item.outputs.length === 1 ? t('1 file') : t('{n} files').replace('{n}', String(item.outputs.length)) }}</span>
                  <span class="sr-only">, {{ openOutputs[i] ? t('expanded') : t('collapsed') }}</span>
                </button>
                <ul v-if="openOutputs[i]" :id="domId(`outputs-${i}`)" class="outputs-list">
                  <li v-for="file in item.outputs" :key="file.file_path" class="outputs-row">
                    <ChatOutputRow :output="file" @open-file="openFileCard" />
                  </li>
                </ul>
              </div>
              <template v-if="item.msg.content?.trim()">
              <button
                type="button"
                class="message-action-btn"
                :title="copiedMessageKey === `assistant-${i}` ? t('Copied') : t('Copy')"
                :aria-label="copiedMessageKey === `assistant-${i}` ? t('Copied') : t('Copy message')"
                @click="copyMessageText(item.msg.content, `assistant-${i}`)"
              >
                <svg v-if="copiedMessageKey === `assistant-${i}`" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
                <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg>
                <span>{{ copiedMessageKey === `assistant-${i}` ? t('Copied') : t('Copy') }}</span>
              </button>
              <button
                type="button"
                class="message-action-btn"
                :class="{ 'message-action-btn--busy': forkLoadingKey === `assistant-${i}` }"
                :title="forkLoadingKey === `assistant-${i}` ? t('Forking…') : t('Fork conversation from here')"
                :aria-label="t('Fork conversation from here')"
                :disabled="forkLoadingKey !== null"
                @click.stop="forkConversation(item.msg, `assistant-${i}`)"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-6 3-12 7"/></svg>
                <span>{{ forkLoadingKey === `assistant-${i}` ? t('Forking…') : t('Fork') }}</span>
              </button>
              <button
                v-if="voice.canRead"
                type="button"
                class="message-action-btn"
                :data-voice-key="voiceKey(item)"
                :class="{ 'voice-playing': voice.playing === voiceKey(item) }"
                :aria-label="voice.playing === voiceKey(item) ? t('Stop reading') : t('Listen to message')"
                @click.stop="readAnswer($event, item)"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect v-if="voice.playing === voiceKey(item)" x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/>
                  <path v-else d="M3 9h4l5-4v14l-5-4H3ZM16 8q4 4 0 8m3-11q7 7 0 14"/>
                </svg>
                <span>{{ voice.playing === voiceKey(item) ? t('Stop') : t('Listen') }}</span>
              </button>
              <span v-if="!voice.open && voice.progress && voice.playing === voiceKey(item)" role="status">
                {{ voice.progress }}
              </span>
              </template>
              <!-- One footer per turn, on its last bubble: the merged answer
                   carries the model and token usage, the turn's last row the
                   completion time and duration. `item.meta` is set only on the
                   closing bubble. Two units rather than one run of separators:
                   when and what ran it, then what it cost. Cost is tokens in
                   and out; the context-window share stays in the rail, which
                   shows it against the window's size. -->
              <div v-if="item.meta" class="message-meta">
                <span v-if="item.meta.timing">
                  <template v-if="item.meta.timestamp">{{ formatTime(item.meta.timestamp) }} · </template>
                  <button
                    type="button" class="turn-duration"
                    :aria-expanded="timingReply === item.key"
                    :aria-label="t('Response timing')"
                    @click="timingReply = timingReply === item.key ? null : item.key"
                  >{{ formatDuration(item.meta.duration_ms ?? item.meta.timing.turn_timing?.total_ms) || t('Response timing') }}</button>
                  <template v-if="item.meta.effective_model"> · {{ item.meta.effective_model }}</template>
                </span>
                <span v-else-if="turnMetaText(item.meta)">{{ turnMetaText(item.meta) }}</span>
                <span v-if="formatTokenUsage(item.meta.usage)" class="tokens-group" v-html="formatTokenUsage(item.meta.usage)"></span>
              </div>
            </div>
            <TurnTimingDetail v-if="item.meta?.timing && timingReply === item.key"
              :server="item.meta.timing.turn_timing" :local="item.meta.timing[localPaint]?.ms" />
          </div>
        </div>
        <!-- System message (errors, etc) -->
        <!-- A background shell the provider ran itself: the same card as a
             `ciao run` wake, drawn from a system row so it never counts as a turn. -->
        <div
          v-else-if="item.kind === 'system' && injectedPrompts.get(item.msg)"
          class="message-wrap injected-prompt-wrap"
          :data-msg-id="item.msg.timestamp ? `msg-${item.msg.timestamp}` : `msg-sys-${i}`"
          :data-msg-index="i"
          data-msg-role="system"
        >
          <InjectedPromptCard
            :prompt="injectedPrompts.get(item.msg)!"
            :raw="''"
            :timestamp="item.msg.timestamp"
            :chat-title="chat.title"
            :schedule="injectedSchedule"
            :known-paths="knownFilePaths"
          >
            <!-- The failed request the new agent has not run yet. -->
            <template v-if="isHandoverItem(i) && recoveryForError(i) && !hasPendingRetry && !chat.archived" #actions>
              <div class="error-actions">
                <button type="button" class="retry-btn" :disabled="view.isStreaming || handoverContinuing" @click="continueAfterHandover(i)">{{ t('Continue') }}</button>
              </div>
            </template>
          </InjectedPromptCard>
        </div>
        <details
          v-else-if="item.kind === 'system' && (keptReply.test(item.msg.content) || modelSwitchFailed.test(item.msg.content))"
          class="message reply-warning"
          :data-msg-id="item.msg.timestamp ? `msg-${item.msg.timestamp}` : `msg-sys-${i}`"
          :data-msg-index="i" data-msg-role="system"
        >
          <summary>
            <AppIcon name="warning" :size="16" />
            <span>
              <strong>{{ modelSwitchFailed.test(item.msg.content) ? t('Could not switch model') : t('Reply kept') }}</strong>
              <span>{{ replyWarningText(item.msg.content) }}</span>
            </span>
            <AppIcon name="chevron" :size="14" />
          </summary>
          <p class="message-content">{{ item.msg.content }}</p>
        </details>
        <div v-else-if="item.kind === 'system'" class="message system" :data-msg-id="item.msg.timestamp ? `msg-${item.msg.timestamp}` : `msg-sys-${i}`" :data-msg-index="i" data-msg-role="system">
          <div class="message-content" v-html="renderMarkdown(item.msg.content)"></div>
        </div>
      </template>
      </ChatTranscriptTurns>

      <div
        v-if="store.recoveryOutcomeStorageUnavailable || (store.unknownRecoveryOutcomes[chat.chat_id] && !store.recoveryInFlight.has(chat.chat_id))"
        class="message-wrap"
        role="alert"
      >
        {{ t('The recovery outcome is unknown. It may already be scheduled or have run. Check its status and reconcile the chat before trying again.') }}
        <button type="button" class="retry-btn" @click="checkUnknownRecovery">{{ t('Check recovery status') }}</button>
        <button type="button" class="retry-btn" @click="stopObservedRecovery">{{ t('Stop observed recovery') }}</button>
        <button v-if="!store.recoveryOutcomeStorageUnavailable" type="button" class="retry-btn" @click="acknowledgeUnknownRecovery">{{ t('I checked the chat') }}</button>
      </div>
      <!-- The stored reason does not prove that a transcript error owns this schedule. -->
      <div v-if="retryPending && chat.retry" class="message-wrap injected-prompt-wrap">
        <InjectedPromptCard
          :prompt="retryNotice"
          :raw="retryCoveredItem?.content ?? ''"
          :timestamp="retryCoveredTimestamp"
          :chat-title="chat.title"
          :known-paths="knownFilePaths"
        >
          <template #actions>
            <ChatRetryState
              :retry="chat.retry"
              :provider="chat.provider"
              :streaming="view.isStreaming"
              :recovery-ready="!!readyRecovery && readyRecovery.chatId === chat.chat_id && readyRecovery.failureId === chat.failure_id && !store.recoveryOutcomeStorageUnavailable && !store.unknownRecoveryOutcomes[chat.chat_id]"
              :chat-id="chat.chat_id"
              :can-fix="retryCoveredFixable"
              @fix="openFixChat(retryCoveredIdx)"
              @continue="openRecoveryPicker(null)"
              @try-now="tryRetryNow"
              @stop="stopRetry"
            />
            <ChatProviderLogin
              v-if="!chat.archived && offersProviderLogin(chat.retry.last_error)"
              :key="[chat.chat_id, chat.provider, chat.model, chat.retry.failed_at, chat.failure_id].join(':')"
              :chat-id="chat.chat_id"
              :provider="chat.provider"
              :model="chat.model"
            />
          </template>
        </InjectedPromptCard>
      </div>

      <!-- Live reasoning trace: shown from the moment streaming starts.
           All in-progress content (tool calls, intermediate text, and current
           streaming text) stays inside this block. The final answer bubble
           only appears after the result event. -->
      <!-- The live turn starts as one expandable activity line. Full steps stay
           in its timeline; the answer bubble appears only after the result. -->
      <ChatLiveTurn v-if="view.isStreaming">
      <div class="trace-block live" :class="{ open: liveTraceOpen }">
        <button
          type="button"
          class="trace-summary"
          :aria-expanded="liveTraceOpen"
          @click="toggleLiveTrace"
        >
          <svg class="trace-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
          <ActivityGlyph :kind="store.chatStalled(chat.chat_id) ? 'alert' : 'working'" />
          <span class="trace-label">{{ store.chatStalled(chat.chat_id) ? t('Not responding') : t('Working') }}</span>
          <span v-if="!store.chatStalled(chat.chat_id)" class="live-preview" aria-live="polite" aria-atomic="true">
            <Transition name="live-step" mode="out-in">
              <span :key="liveStepIdentity" class="live-preview-text" :aria-hidden="liveStepPreview === LIVE_STEP_PLACEHOLDER ? 'true' : undefined">{{ liveStepPreview }}</span>
            </Transition>
          </span>
          <span v-if="liveTraceMetaParts.length" class="trace-meta">
            <span
              v-for="part in liveTraceMetaParts"
              :key="part.key"
              :class="['trace-meta-part', `part-${part.key}`, { 'part-important': part.isImportant }]"
            >
              <span class="part-text-long">{{ part.text }}</span>
              <span class="part-text-short">{{ part.shortText || part.text }}</span>
            </span>
          </span>
          <span class="sr-only">, {{ liveTraceOpen ? t('expanded') : t('collapsed') }}</span>
        </button>
        <!-- The agent's latest text step, readable under the Working line while
             the trace is closed, from its first streamed word. An open trace
             shows it as its newest step instead. At the turn's end it folds
             into the finished trace, or becomes the reply in place. Announced
             once per text step, when the step is finished. -->
        <span class="sr-only" aria-live="polite" aria-atomic="true">{{ liveUpdateAnnouncement }}</span>
        <!-- The same text step the open trace draws (gutter rule, message
             glyph, trace text), so it reads as part of the work, not as a
             reply: only the trace's newest step, without its scroll box. -->
        <div
          v-if="showLiveUpdate"
          class="trace-body live-update"
          :class="{ 'live-update--clipped': liveUpdateOverflows && !liveUpdateExpanded }"
          :data-update-key="liveUpdateKey"
        >
          <div class="trace-step trace-step--note" :class="{ 'trace-step--now': liveUpdateStreaming }">
            <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z" /></svg></span>
            <div class="live-update-step">
              <div
                :id="domId('live-update-body')"
                :key="liveUpdateKey"
                ref="liveUpdateBodyEl"
                v-first-text="store.streamingPaint[props.chatId]"
                class="trace-text live-update-body"
                :class="{ 'trace-streaming': liveUpdateStreaming, 'live-update-body--expanded': liveUpdateExpanded }"
                v-html="liveUpdateHtml"
              ></div>
              <button
                v-if="liveUpdateOverflows"
                type="button"
                class="live-update-more"
                :aria-expanded="liveUpdateExpanded"
                :aria-controls="domId('live-update-body')"
                @click="toggleLiveUpdate"
              >{{ liveUpdateExpanded ? t('Show less') : t('Show more') }}</button>
            </div>
          </div>
        </div>
        <div
          v-if="liveTraceOpen && (view.currentTimeline.length || liveUpdateStreaming || hasLiveThinking)"
          ref="liveTraceBodyEl"
          class="trace-body"
          @click="onLiveTraceBodyClick"
          @scroll.passive="onLiveBodyScroll"
        >
          <template v-for="(entry, j) in view.currentTimeline" :key="j">
            <div v-if="entry.kind === 'tool'" class="trace-step trace-step--tool">
              <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 4 4-4 4M11 16h8" /></svg></span>
              <div class="trace-tools">
                <div
                  v-for="(line, k) in activityLines(entry.content)"
                  :key="k"
                  class="activity-line"
                  :class="{ subagent: isSubagentLine(line), failed: entry.kind === 'tool' && entry.failed?.[k] === true }"
                  v-html="renderActivityLine(line)"
                ></div>
              </div>
            </div>
            <div v-else-if="entry.kind === 'shell'" class="trace-step trace-step--shell">
              <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 4 4-4 4M11 16h8" /></svg></span>
              <ShellCard :card="entry.card" />
            </div>
            <div v-else-if="entry.kind === 'schedule'" class="trace-step trace-step--schedule">
              <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></svg></span>
              <ScheduleCard :card="entry.card" />
            </div>
            <div v-else-if="entry.kind === 'subagent'" class="trace-step trace-step--subagent">
              <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 11h14v8H5zM12 4v3M9 15h.01M15 15h.01" /></svg></span>
              <SubagentCard
                :card="entry.card"
                live
                :active="entry.card.tool_use_id === view.currentSubagentActivity"
                @open-file="openFileCard"
              />
            </div>
            <div v-else-if="entry.kind === 'filecard'" class="trace-step trace-step--file">
              <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l3 3v15H6z" /></svg></span>
              <button
                type="button"
                class="file-card"
                @click="openFileCard(entry.file_path)"
                :title="entry.file_path"
              >
                <AppIcon class="file-card-icon" :name="fileCardIcon(entry.file_path)" :size="16" />
                <span class="file-card-main">
                  <span class="file-card-name">{{ fileCardBasename(entry.file_path) }}</span>
                  <span class="file-card-meta">
                    <span class="file-card-action">{{ t(entry.action) }}</span>
                    <span v-if="fileCardDirname(entry.file_path)" class="file-card-dir"> · {{ fileCardDirname(entry.file_path) }}</span>
                  </span>
                </span>
                <span class="file-card-chevron" aria-hidden="true">&#8599;</span>
              </button>
            </div>
            <div v-else-if="entry.kind === 'thinking'" class="trace-step trace-step--thought">
              <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9V16h7v-2.1A6 6 0 0 0 12 3z" /></svg></span>
              <div class="thinking-block">
                <button
                  type="button"
                  class="thinking-toggle"
                  :aria-expanded="thinkingExpanded"
                  @click.stop="toggleThinking"
                >
                  <span>{{ thinkingExpanded ? t('Thought') : t('Thought (collapsed)') }}</span>
                </button>
                <div v-if="thinkingExpanded" class="trace-text trace-thinking" v-html="renderMarkdown(entry.content)"></div>
              </div>
            </div>
            <div
              v-else-if="entry.kind === 'status'"
              class="trace-text trace-status"
              v-html="renderMarkdown(entry.content)"
            ></div>
            <div v-else class="trace-step trace-step--note">
              <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z" /></svg></span>
              <div v-first-text="store.streamingPaint[props.chatId]" class="trace-text" v-html="renderMarkdown(entry.content)"></div>
            </div>
          </template>
          <div v-if="hasLiveThinking" class="trace-step trace-step--thought trace-step--now">
            <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9V16h7v-2.1A6 6 0 0 0 12 3z" /></svg></span>
            <div class="thinking-block">
              <button
                type="button"
                class="thinking-toggle"
                :aria-expanded="thinkingExpanded"
                @click.stop="toggleThinking"
              >
                <span>{{ thinkingExpanded ? t('Thinking') : t('Thinking (collapsed)') }}</span>
              </button>
              <div v-if="thinkingExpanded" class="trace-text trace-thinking trace-streaming" v-html="liveThinkingHtml"></div>
            </div>
          </div>
          <div v-if="liveUpdateStreaming" class="trace-step trace-step--note trace-step--now">
            <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z" /></svg></span>
            <div v-first-text="store.streamingPaint[props.chatId]" class="trace-text trace-streaming" v-html="liveUpdateHtml"></div>
          </div>
        </div>
      </div>
      </ChatLiveTurn>
      <!-- Share Working's row so a wake changes the status in place. -->
      <div v-else-if="hasRunningWork || replyPending" class="background-activity" role="status">
        <span v-if="runningWork.agents.length">
          <ActivityGlyph kind="working" />
          {{ runningWork.agents.length === 1 ? t('1 subagent running') : t('{n} subagents running').replace('{n}', String(runningWork.agents.length)) }}
        </span>
        <span v-else-if="replyPending">
          <ActivityGlyph kind="working" />
          {{ t('Reply pending') }}
        </span>
        <span v-if="backgroundShells">
          <ActivityGlyph kind="run" />
          {{ runningShellsLabel(backgroundShells) }}
        </span>
      </div>

      <ChatStalledTurn v-if="store.chatStalled(chat.chat_id) || restartingStalled" :key="`stalled-${chat.chat_id}`" :chat-id="chat.chat_id" @busy="restartingStalled = $event" />

      <div v-if="replyChoices.length" class="question-options reply-choices" role="group" :aria-label="t('Suggested replies')">
        <div v-for="choice in replyChoices" :key="`${choice.revision}:${choice.index}`" class="reply-choice">
          <button type="button" class="question-option" :aria-keyshortcuts="choice.key"
            :title="t('Send')" @click="useReply(choice, false)">
            <span class="question-option-main">
              <span class="question-option-key" aria-hidden="true">{{ choice.key }}</span>
              <span class="question-option-text">
                <span class="question-option-label" :class="{ command: choice.description }">{{ choice.text }}</span>
                <span v-if="choice.description" class="question-option-desc">{{ choice.description }}</span>
              </span>
              <span class="reply-send">{{ t('Send') }}</span>
            </span>
          </button>
          <button type="button" class="reply-edit" :title="t('Edit')" :aria-label="`${t('Edit')}: ${choice.text}`"
            @click="useReply(choice, true)"><AppIcon name="edit" /></button>
        </div>
      </div>
      <ArchiveSuggestion
        v-else-if="chat.archive_suggested && afterAnswer"
        :key="chat.chat_id" :chat="chat" />
      <div></div>

      <!-- Floating "Comment" pill is teleported to body so it isn't clipped by
           .messages (position: relative + overflow-y: auto). -->
      <Teleport to="body">
        <button
          v-if="selectionAnchor"
          class="chat-comment-trigger"
          :style="commentTriggerStyle(selectionAnchor)"
          @mousedown.prevent
          @click="openCommentForSelection()"
          type="button"
          :title="t('Comment on this selection')"
        >
          <AppIcon class="chat-comment-trigger-icon" name="comment" />
          {{ t('Comment') }}
        </button>

      </Teleport>
      <CommentComposePopover
        v-if="commentDraft && draftAnchor"
        ref="commentComposeDraftRef"
        :anchor="commentDraft && draftAnchor ? draftAnchor : null"
        v-model="composeText"
        v-model:images="commentDraftImages"
        v-model:image-names="commentDraftImageNames"
        :chat-id="props.chatId || null"
        @cancel="cancelChatComment"
        @save="saveChatComment"
      />
      <!-- Same popover, editing an existing comment. Anchored to the chip that
           opened it rather than to a selection, since the text it annotates may
           be scrolled out of view. -->
      <CommentComposePopover
        v-if="editingChatCommentId && chipEditAnchor"
        :key="editingChatCommentId"
        :anchor="editingChatCommentId ? chipEditAnchor : null"
        v-model="editingChatCommentText"
        v-model:images="editingChatCommentImages"
        v-model:image-names="editingChatCommentImageNames"
        :chat-id="props.chatId || null"
        @cancel="cancelEditChatComment"
        @save="editingChatCommentId && saveEditChatComment(editingChatCommentId)"
      />
      <!-- Read popover for a comment highlight. Owns its own state so hovering
           a highlight doesn't re-render the transcript; see the component. -->
      <ChatCommentPopover
        ref="commentPopover"
        :comments="view.pendingChatComments"
        :draft-id="DRAFT_COMMENT_ID"
        @edit="openEditFromChatPopover"
        @delete="deleteChatComment"
      />
      </div>
    </div>


      <!-- Scroll-to-bottom floats inside the scroll area so it tracks the
           composer height: .chat-with-sidebar ends at the top of the input
           bar, so bottom:12px stays 12px above the composer even when the
           textarea expands to 200px. Previously it was absolute to
           .chat-panel at bottom:72px and was overlapped by an expanding
           composer (see screenshot where the chevron sits mid-text). -->
      <button
        v-if="showScrollBtn"
        class="scroll-to-bottom-btn"
        @click="scrollToBottom"
        :title="t('Scroll to bottom')"
        :aria-label="t('Scroll to bottom')"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
      </button>
    </div>

    <!-- AskUserQuestion picker. The model paused mid-turn to ask the user
         a structured question; we render an interactive option list so the
         answer flows back as the next user message. The SDK's built-in CLI
         picker can't run headless, so this is the only path. -->
    <div v-if="questionCardVisible" ref="questionCardEl" class="question-card question-form-card">
      <div class="question-card-header">
        <AppIcon class="question-card-icon" name="question" :size="18" />
        <span class="question-card-title">{{ t('The model has a question') }}</span>
        <button class="question-card-dismiss" :disabled="questionSubmitting" @click="dismissQuestions" :title="t('Dismiss')">&times;</button>
      </div>
      <div class="question-form-body" role="region" :aria-label="t('Question details')" tabindex="0">
      <p v-if="activeQuestions[0]?.stale" class="question-card-note">{{ t('The engine restarted. Your answer will be sent as a message.') }}</p>
      <template v-for="(q, qi) in activeQuestions" :key="qi">
        <div v-if="isQuestionActive(qi, q)" class="question-block">
          <div class="question-block-header">
          <span v-if="q.header" class="question-block-chip">{{ q.id === '__freeform__' ? t(q.header) : q.header }}</span>
          <span v-if="q.multiSelect" class="question-block-multi">{{ t('multi-select') }}</span>
        </div>
        <div v-if="q.question || !q.header" class="question-block-prompt">
          {{ q.id === '__freeform__' ? t(q.question) : questionPromptLabel(q, qi, t('Question {n}')) }}
        </div>
        <div class="question-options">
          <button
            v-for="(opt, oi) in q.options"
            :key="`${opt.value ?? opt.label}-${oi}`"
            type="button"
            class="question-option"
            :class="{ selected: isQuestionOptionSelected(qi, opt.value ?? opt.label) }"
            :aria-keyshortcuts="questionOptionShortcut(qi, oi) || undefined"
            :disabled="questionSubmitting"
            @blur="markQuestionTouched(qi)"
            @click="toggleQuestionOption(qi, opt.value ?? opt.label, q.multiSelect)"
          >
            <span class="question-option-main">
              <!-- Keyboard hint, not part of the label: only rendered where the
                   digit actually works (first question, first nine options). -->
              <span
                v-if="questionOptionShortcut(qi, oi)"
                class="question-option-key"
                aria-hidden="true"
              >{{ questionOptionShortcut(qi, oi) }}</span>
              <span class="question-option-text">
                <span class="question-option-label">{{ opt.label }}</span>
                <span v-if="opt.description" class="question-option-desc">{{ opt.description }}</span>
              </span>
            </span>
          </button>
        </div>
        <DictationField v-if="q.allowOther && isQuestionActive(qi, q)"
          :disabled="questionInputType(q) !== 'text' || !!q.pattern" :key="`${q.requestId}:${q.id}`"
          @recording="dictatingAnswer = $event">
          <input
            :type="q.isSecret ? 'password' : questionInputType(q)"
            class="question-other"
            :placeholder="t('Other (free text)')"
            :disabled="questionSubmitting"
            :minlength="q.minLength"
            :maxlength="q.maxLength"
            :pattern="q.pattern"
            :min="q.minimum"
            :max="q.maximum"
            :step="q.type === 'integer' ? 1 : undefined"
            :aria-invalid="Boolean(questionValidationMessage(q, qi))"
            :value="questionAnswers[qi]?.other || ''"
            @blur="markQuestionTouched(qi)"
            @input="setQuestionOther(qi, ($event.target as HTMLInputElement).value)"
          />
        </DictationField>
        <p
          v-if="questionValidationMessage(q, qi)"
          class="question-validation"
        >{{ questionValidationMessage(q, qi) }}</p>
        </div>
      </template>
      <div v-if="questionError" class="question-card-error">{{ questionError }}</div>
      </div>
      <div class="question-card-actions">
        <button class="btn-small" type="button" :disabled="questionSubmitting" @click="dismissQuestions">{{ t('Cancel') }}</button>
        <button class="btn-primary btn-small" type="button" :disabled="dictatingAnswer || questionSubmitting || !allQuestionsAnswered" @click="submitQuestionAnswers">
          {{ questionSubmitting ? t('Sending…') : t('Send answer') }}
        </button>
      </div>
    </div>

    <!-- Image-capability question. The server paused before dispatch because
         the selected model can't see images. The card shows the full
         provider-filtered ModelSelector (vision-capable models only) with the
         current model visible but disabled. Picking one switches the chat and
         re-dispatches the turn with the image; Cancel (or the 30s timeout)
         closes the turn with a system bubble. -->
    <div v-if="activeCapabilityQuestions.length" class="question-card capability-card">
      <div class="question-card-header">
        <span class="question-card-icon">&#128444;</span>
        <span class="question-card-title">{{ t('This model can\'t see images') }}</span>
        <span class="capability-countdown">{{ capabilityRemaining(activeCapabilityQuestions[0]) }}s</span>
      </div>
      <div
        v-for="q in activeCapabilityQuestions"
        :key="q.request_id"
        class="question-block capability-picker-block"
      >
        <ModelSelector
          :model-value="q.current_model"
          :sections="capabilitySectionsFor(q)"
          :disabled="capabilityExpired(q)"
          :active-models="[q.current_model]"
          searchable
          :placeholder="t('Pick a vision model...')"
          @select="(val) => handleCapabilityPickerSelect(q, val)"
        />
      </div>
      <div class="question-card-actions">
        <button
          class="btn-small"
          type="button"
          :disabled="capabilityExpired(activeCapabilityQuestions[0])"
          @click="cancelCapability(activeCapabilityQuestions[0])"
        >{{ t('Cancel') }}</button>
      </div>
    </div>

    <!-- Pending Auto-mode permission prompts. Shown above queued/input so
         the user can't miss them. Each prompt sticks until it's approved or
         denied; the server resolves still-open prompts on turn teardown.
         Only the first is expanded by default: a permission blocks a tool
         mid-turn, so it outranks a question, but several stacked cards used to
         push the transcript off screen. The rest are reachable via the dock
         strip below. -->
    <div v-if="pendingApprovals.length" class="permission-requests">
      <div
        v-for="(p, pi) in visibleApprovals"
        :key="p.request_id"
        class="permission-card"
      >
        <div class="permission-header">
          <svg class="permission-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter"><path d="M12 3l7 3.5v5c0 4.5-3 7.75-7 9-4-1.25-7-4.5-7-9v-5L12 3z"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>
          <span class="permission-tool">{{ p.tool_name }}</span>
          <span v-if="permissionReason(p)" class="permission-message">{{ permissionReason(p) }}</span>
        </div>
        <!-- Flat argument objects (the common case: MCP tools, Skill calls)
             render as labelled rows, so a long `prompt` value reads as prose
             instead of a JSON wall that gets clipped by the scroll box and
             looks like the request failed to parse. Nested payloads and bare
             strings fall back to the raw text. -->
        <dl v-if="!p.shell_command && permissionArgs(p.tool_input)" class="permission-args">
          <template v-for="f in permissionArgs(p.tool_input)" :key="f.key">
            <dt>{{ f.key }}</dt>
            <dd>{{ f.value }}</dd>
          </template>
        </dl>
        <pre v-else-if="p.tool_input" class="permission-input" tabindex="0" :aria-label="p.shell_command ? t('Exact shell command awaiting approval') : t('Permission request details')">{{ p.shell_command ? p.tool_input : formatToolInput(p.tool_input) }}</pre>
        <div v-if="p.shell_command" class="permission-cwd"><span>{{ t('Working directory') }}</span><code>{{ p.shell_cwd || t('Unknown') }}</code></div>
        <div class="permission-actions">
          <button
            class="btn-deny"
            :aria-keyshortcuts="permissionShortcut('deny', pi) || undefined"
             :disabled="permissionSubmittingFor(p.request_id, p.session_id)"
            @click="store.respondPermission(chat.chat_id, p.request_id, false, 'User denied', p.session_id || '')"
          ><span v-if="permissionShortcut('deny', pi)" class="permission-key" aria-hidden="true">{{ permissionShortcut('deny', pi) }}</span>{{ t('Deny') }}</button>
          <button
            class="btn-approve"
            :aria-keyshortcuts="permissionShortcut('approve', pi) || undefined"
             :disabled="permissionSubmittingFor(p.request_id, p.session_id)"
            @click="store.respondPermission(chat.chat_id, p.request_id, true, '', p.session_id || '')"
          ><span v-if="permissionShortcut('approve', pi)" class="permission-key" aria-hidden="true">{{ permissionShortcut('approve', pi) }}</span>{{ t('Approve') }}</button>
        </div>
        <div v-if="permissionErrorFor(p.request_id, p.session_id)" class="question-card-error">{{ permissionErrorFor(p.request_id, p.session_id) }}</div>
      </div>
    </div>

    <!-- Needs-you cards: generic actions this chat is waiting on the user for.
         Kept above the queue and composer, keyed by action id so a replaced
         action becomes a new card. MCP recovery remains in Chat details. -->
    <NeedsYouStack v-if="needsYouActions.length" :chat-id="chat.chat_id" :actions="needsYouActions" :numbered-id="numberedRequest?.id" />

    <div v-for="draft in store.unsentFor(chat.chat_id)" :key="draft.send_id" class="queued-chip unsent">
      <div class="queued-body">
        <span class="queued-label">{{ draft.rejection ? t('Not sent') : t('Send unconfirmed') }}</span>
        <QueuedMessageContent :text="draft.text" :images="draft.images" :chat-id="chat.chat_id" />
      </div>
      <span class="unsent-reason">{{ draft.rejection || t('Check the conversation before sending this again.') }}</span>
      <div class="queued-controls">
        <button v-if="draft.rejection" type="button" class="queued-send-now" @click="store.retryUnsent(chat.chat_id, draft.send_id)">{{ t('Retry send') }}</button>
        <button type="button" class="queued-send-now" @click="store.dismissUnsent(chat.chat_id, draft.send_id)">{{ t('Dismiss') }}</button>
      </div>
    </div>

    <!-- Queued messages (sent while a response was already streaming). -->
    <div v-if="view.currentQueued.length && (!dockPrimary || dockExpanded)" class="queued-messages">
      <div v-if="queueFolds && (!dockPrimary || canSendAll)" class="queued-head">
        <button
          v-if="!dockPrimary"
          type="button"
          class="queued-toggle"
          :aria-expanded="dockExpanded"
          @click="dockExpanded = !dockExpanded"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M6 3.5 10.5 8 6 12.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span aria-live="polite">{{ queueCountLabel }}<template v-if="hiddenHeldCount"> · {{ t('{n} waiting for you').replace('{n}', String(hiddenHeldCount)) }}</template></span>
        </button>
        <span v-else class="queued-count">{{ queueCountLabel }}</span>
        <button
          v-if="canSendAll"
          type="button"
          class="queued-send-all"
          :title="t('Request to send these together now')"
          @click="sendNow($event, waitingIds)"
        >{{ t('Send all now') }}</button>
      </div>
      <div class="queued-list">
        <div
          v-for="(q, i) in visibleQueued"
          :key="q.id || i"
          class="queued-chip"
          tabindex="-1"
          :data-queue-id="q.id"
        >
          <div class="queued-body">
            <QueuedMessageContent :text="q.text" :images="q.images" :chat-id="chat.chat_id" clamped>
              <template v-if="/[@/]|chat-/.test(q.text)" #text="{ text }">
                <span v-chat-mentions v-html="renderQueuedText(text)"></span>
              </template>
              <span v-if="q.settling" class="queued-state" role="status">{{ t('Waiting for the agent to finish replying') }}</span>
              <span v-else-if="view.isStreaming" class="queued-state">{{ q.held ? t('Waiting for you') : t('Sends after this reply') }}</span>
              <span v-else class="queued-state">{{ t('Waiting') }}</span>
            </QueuedMessageContent>
          </div>
          <div class="queued-actions">
            <button
              v-if="!q.settling && !view.isStreaming"
              type="button"
              class="queued-send-now"
              :title="t('Request to send this message now')"
              @click="sendNow($event, [q.id])"
            >{{ t('Send now') }}</button>
            <QueuedMessageMenu
              :streaming="view.isStreaming && !q.settling"
              :can-move-up="store.canReorderQueued(chat.chat_id, i, i - 1)"
              :can-move-down="store.canReorderQueued(chat.chat_id, i, i + 1)"
              @edit="startEditQueue(q)"
              @up="store.reorderQueued(chat.chat_id, i, i - 1)"
              @down="store.reorderQueued(chat.chat_id, i, i + 1)"
              @remove="store.removeQueued(chat.chat_id, i)"
              @interrupt="store.sendQueuedNow(chat.chat_id, [q.id], true)"
            />
          </div>
        </div>
      </div>
    </div>
    <p v-if="queueEditNotice" class="queue-edit-notice queue-notice" role="status">{{ queueEditNotice }}</p>

    <!-- Dock strip: one counted line for everything not expanded above, so the
         dock never grows past one card plus this. Rendered whenever there is
         anything to collapse OR anything already expanded, so the disclosure
         works in both directions. -->
    <div v-if="dockStripVisible" class="dock-strip-wrap">
      <!-- aria-live sits on an inner span: an explicit role="status" on the
           button would override its implicit button role and drop
           aria-expanded, so assistive tech would stop treating it as a
           control. -->
      <button
        type="button"
        class="dock-strip"
        :aria-expanded="dockExpanded"
        @click="dockExpanded = !dockExpanded"
      >
        <span class="dock-chevron" aria-hidden="true">{{ dockExpanded ? '▾' : '▸' }}</span>
        <span class="dock-strip-items" role="status" aria-live="polite">
          <span
            v-for="item in dockDeferred"
            :key="item.key"
            class="dock-pill"
            :class="{ 'dock-pill--blocking': item.blocking }"
          >{{ item.label }}</span>
          <span v-if="dockExpanded && !dockDeferred.length" class="dock-pill">{{ t('collapse') }}</span>
        </span>
      </button>
    </div>

    <!-- @-mention picker (textarea version: inserts plain backend-facing text) -->
    <div v-if="showMentionPicker" class="commands-picker mention-picker" role="listbox" :aria-label="t('Mentions')">
      <div
        v-for="(item, i) in filteredMentions"
        :key="`${item.kind}:${item.insertText}`"
        class="commands-picker-row mention-picker-row"
        :class="{ active: i === mentionHighlightIdx }"
        role="option"
        :aria-selected="i === mentionHighlightIdx"
        @mousedown.prevent="mentionPicker.select(item)"
        @mouseenter="mentionHighlightIdx = i"
      >
        <div class="commands-picker-head">
          <span class="mention-picker-kind">{{ t(item.kind) }}</span>
          <span class="commands-picker-name" :title="`@${item.insertText}`">@{{ item.label }}</span>
        </div>
        <div class="commands-picker-desc">{{ item.description }}</div>
      </div>
    </div>

    <!-- Slash-command picker. Skills can be picked from any slash token;
         Ciao-owned commands remain start-of-message only. -->
    <SlashCommandPicker
      v-if="slash.visible.value"
      class="commands-picker"
      :commands="slash.matches.value"
      :highlight="slash.highlight.value"
      @pick="slash.insert($event, autoResize)"
      @highlight="slash.highlight.value = $event"
    />

    <div class="input-bar">
      <template v-if="chat.archived">
        <!-- Sits where the composer was, in the composer's shape, so the
             footer keeps its place and the way forward reads as the next step. -->
        <div class="archived-notice">
          <Transition name="reading" @before-leave="el => el.setAttribute('inert', '')">
            <ListenControls v-if="voice.inlinePlayback" :paused="voice.readingPaused" :can-pause="voice.canPauseReading"
              @toggle="voice.toggleReading" @stop="voice.interrupt" />
          </Transition>
          <p class="archived-notice-text">{{ t('This chat is archived.') }}</p>
          <div class="archived-notice-actions">
            <!-- The memory pass this chat spawned, if one did. The pass lives in
                 a project the sidebar hides, so this is the durable way back to
                 it. -->
            <button
              v-if="archiveMemoryPassChatId"
              class="btn-small archive-memory-pass-btn"
              type="button"
              @click="openMemoryPass"
            >{{ t('Open memory pass') }}</button>
            <button class="btn-primary btn-small continue-chat-btn" type="button" @click="continueChat" :disabled="isContinuing">
              {{ isContinuing ? t('Continuing…') : heldSettledTask ? t('Continue the task in a new chat') : t('Continue in new chat') }}
            </button>
          </div>
        </div>
      </template>
      <template v-else>
        <!-- The command surface: staged attachments, the prompt, then one bar
             with the model, attach and the forward action. Same
             shape as Home's composer so the two read as one control. -->
        <ComposerSurface
          :class="{
            'composer-surface--question': questionCardVisible,
            'voice-dock': voiceDockOpen,
          }"
          :role="voiceDockOpen ? 'group' : undefined"
          :aria-label="voiceDockOpen ? (voice.phase === 'dictating' ? t('Dictation') : t('Voice mode')) : undefined"
        >
          <Transition name="reading" @before-leave="el => el.setAttribute('inert', '')">
            <ListenControls v-if="voice.inlinePlayback" :paused="voice.readingPaused" :can-pause="voice.canPauseReading"
              @toggle="voice.toggleReading" @stop="voice.interrupt" />
          </Transition>
          <div v-if="voice.inline && voice.preparing" class="dictation-preparing" role="status">{{ t('Preparing dictation…') }}</div>
          <DictationWave v-else-if="voice.inlineSignal" :levels="voice.levels.mic" :since="voice.recordingSince" :processing="voice.finishing" />
          <ImageReferenceReview v-if="reviewImages" :disabled="uploadsInFlight" @confirm="reviewImages = false" />
          <!-- Staged attachments. Images, chat comments and file comments share one
               lifecycle (staged here, sent with the next message, cleared on send),
               so they share one row above the input. A chip is a summary; clicking a
               chat-comment chip opens an edit popover anchored to it. -->
          <div
            v-if="uploads.length || view.pendingImages.length || view.pendingFiles.length || view.pendingChatComments.length || view.pendingComments.length"
            class="pending-attachments"
          >
            <ComposerImageChip
              v-for="(image, i) in composer.imageChips.value"
              :key="image.key"
              :source="image.source"
              :download-name="image.ref"
              :uploaded="!!image.ref"
              :upload="image.upload"
              :label="image.label"
              :chat-id="chat.chat_id"
              @remove="removePendingImage(i)"
            />
            <ComposerAttachmentChip
              v-for="upload in uploads.filter(u => u.image === undefined)"
              :key="`file-upload-${upload.id}`"
              :name="upload.label" :upload="upload"
            />
            <ComposerAttachmentChip
              v-for="(f, i) in view.pendingFiles"
              :key="`file-${f.ref}`"
              :name="f.name"
              :uploaded="!f.inPlace"
              :in-place="f.inPlace"
              :outside="f.outside"
              @remove="removePendingFile(i)"
            />
            <span
              v-for="c in view.pendingChatComments"
              :key="`cc-${c.id}`"
              class="comment-chip"
              :class="{ 'is-editing': editingChatCommentId === c.id }"
            >
              <AppIcon class="comment-chip-icon" name="comment" :size="14" />
              <button
                type="button"
                class="comment-chip-body"
                @click.stop.prevent="openChatCommentChip(c.id, $event)"
                :title="`${c.selection}\n\n${c.comment}`"
              >
                <span class="comment-chip-quote">"{{ truncate(c.selection, 40) }}"</span>
                <span class="comment-chip-note">{{ truncate(c.comment, 40) }}</span>
              </button>
              <button class="comment-chip-remove" @click.stop.prevent="deleteChatComment(c.id)" :title="t('Remove')">&times;</button>
            </span>
            <span v-for="c in view.pendingComments" :key="`fc-${c.id}`" class="comment-chip">
              <AppIcon class="comment-chip-icon" name="doc" :size="14" />
              <button
                type="button"
                class="comment-chip-body"
                @click.stop.prevent="openFileCommentChip(c)"
                :title="`${c.path}\n\n${c.selection}\n\n${c.comment}`"
              >
                <span class="comment-chip-file">
                  {{ fileCardBasename(c.path) }}
                  <span v-if="formatCommentLocation(c)" class="comment-chip-line">· {{ formatCommentLocation(c) }}</span>
                </span>
                <span class="comment-chip-note">{{ truncate(c.comment, 40) }}</span>
              </button>
              <button class="comment-chip-remove" @click="store.removePendingComment(c.id)" :title="t('Remove')">&times;</button>
            </span>
          </div>
          <textarea
            v-if="!voiceDockOpen"
            ref="inputEl"
            v-model="inputText"
            v-live-ink="liveInk"
            v-draft-mentions="draftMentions"
            class="chat-input"
            :data-idle-composer="!inputText && !composing && !voice.open ? '' : undefined"
            :placeholder="voice.inlineRecording ? t('Dictating…') : inputPlaceholder"
            rows="1"
            @compositionstart="composing = true; startComposition()"
            @compositionend.capture="composing = false; finishComposition()"
            @keydown="handleKeydown"
            @input="handleInput"
            @paste="handlePaste"
            @focus="handleInputFocus"
            @click="refreshComposerPickers"
          ></textarea>
          <div
            class="input-actions composer-bar"
            :class="{
              'composer-bar--voice': voiceDockOpen,
              'composer-bar--dictating': voice.inline || voice.preparing,
              'composer-bar--compact': compactComposerBar,
            }"
            ref="composerBarEl"
            :tabindex="touchKeyboard() ? undefined : -1"
            role="group"
            :aria-label="t('Message composer')"
          >
            <div ref="voiceTextTarget" class="voice-text-target"></div>
            <DropdownMenuRoot v-if="compactComposerBar" :modal="false" @update:open="voiceOptionsOpen = voiceDockOpen && $event">
              <ComposerOptionsMenu
                :model-detail="modelMenuDetail"
                :attach-in-place="dropHostKind === 'native'"
                :voice-available="showVoiceButtons"
                :dictating="voice.inline"
                :preparing="voice.preparing || (voice.inline && voice.finishing)"
                :can-start-voice="showStartVoiceMenu"
                :voice-busy="voiceState.loading || voice.micBusy"
                :running-agents="runningWork.agents.length"
                :running-shells="runningWork.shells.length"
                :loop-label="loopMenuLabel"
                :loop-count="chatLoops.length"
                @model="openComposerModelPicker"
                @attach-copy="openAttachPicker"
                @attach-in-place="pickInPlace"
                @open-loop="openComposerLoop"
                @stop-loop="stopComposerLoop"
                @dictate="handleComposerDictate"
                @start-voice="voice.start()"
                :in-voice="voiceDockOpen"
                :can-mute="voiceDockOpen && voice.phase === 'listening' && !voice.muted && !voice.holding"
                @mute="voice.mute"
              />
              <DropdownMenuTrigger as-child>
                <button
                  ref="composerOptionsBtn"
                  type="button"
                  class="composer-more-btn"
                  :aria-label="t('Composer options')"
                  :title="t('Composer options')"
                >
                  <svg v-if="voiceDockOpen" width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <circle v-for="x in [5,12,19]" :key="x" :cx="x" cy="12" r="1.8" />
                  </svg>
                  <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                  </svg>
                  <span v-if="hiddenComposerState" class="composer-more-dot" aria-hidden="true"></span>
                </button>
              </DropdownMenuTrigger>
            </DropdownMenuRoot>
            <!-- The model picker's trigger lives in the composer, where the next
                 message is written, as on Home. The selector itself (thinking
                 levels, Option+M) is unchanged; it opens upward from here. -->
            <ComposerModelPicker
              v-model:open="showModelPicker"
              :class="{ 'composer-model--picking': compactComposerBar && showModelPicker }"
              :inert="compactComposerBar && !showModelPicker"
              :aria-hidden="compactComposerBar && !showModelPicker ? 'true' : undefined"
              :provider="activeBucket"
              :provider-label="chipProviderLabel"
              :model-label="chipModelLabel"
              :thinking-label="chipThinkingLabel"
              :model-value="canonicalTier(activeModelId)"
              :active-models="activeModelHighlights"
              :sections="pickerModelSections"
              :filter-section="capabilityPickerSection"
              :labelled-by="isRecoveryPicker ? domId('model-picker-recovery-title') : ''"
              :described-by="isRecoveryPicker ? domId('model-picker-recovery-note') : ''"
              :refreshing="modelsRefreshing"
              :return-focus="!isRecoveryPicker && !compactComposerBar"
              eager
              @select="selectModel"
              @refresh="refreshModels"
            >
              <template #compact><AppIcon class="compact-model" name="model" :size="18" /></template>
              <template v-if="isRecoveryPicker" #header>
                <div class="model-picker-recovery">
                  <p :id="domId('model-picker-recovery-title')" class="model-picker-recovery__title">{{ t('Continue with the current model') }}</p>
                  <p :id="domId('model-picker-recovery-note')" class="model-picker-recovery__note">
                    {{ recoveryContext?.mode === 'continue'
                      ? t('Choose the current model to send “continue”; this may incur usage charges. Model and Thinking changes are unavailable during recovery.')
                      : t('Choose the current model to retry the original request; this may incur usage charges. Model and Thinking changes are unavailable during recovery.') }}
                  </p>
                </div>
              </template>
              <template v-if="showThinkingLevels || !isRecoveryPicker" #footer>
                <div class="picker-footer-groups">
                  <div v-if="showThinkingLevels" class="thinking-levels">
                    <span :id="domId('thinking-levels-label')" class="thinking-levels__label">{{ t('Thinking') }}</span>
                    <div class="thinking-levels__chips" role="group" :aria-labelledby="domId('thinking-levels-label')">
                      <button
                        v-for="level in ['', ...filteredThinkingLevels]"
                        :key="level"
                        type="button"
                        class="thinking-chip"
                        :class="{ 'thinking-chip--active': thinkingChipLevel === level }"
                        :aria-pressed="thinkingChipLevel === level"
                        :disabled="isRecoveryPicker || modeWritePending"
                        @click="selectThinking(level)"
                      >
                        {{ level ? t(level.charAt(0).toUpperCase() + level.slice(1)) : t('Auto') }}
                      </button>
                    </div>
                    <!-- A narrow footer swaps the segments for a menu button, so
                         six levels never scroll sideways on a phone. -->
                    <MenuSelect
                      trigger-class="thinking-levels__menu"
                      :model-value="thinkingChipLevel"
                      :options="thinkingMenuOptions"
                      :disabled="isRecoveryPicker || modeWritePending"
                      :labelled-by="domId('thinking-levels-label')"
                      @select="selectThinking"
                    />
                  </div>
                  <div v-if="!isRecoveryPicker" class="permission-modes">
                    <span :id="domId('permission-mode-label')" class="thinking-levels__label">{{ t('Permission mode') }}</span>
                    <PermissionModeMenu
                      :model-value="chat.mode"
                      :modes="permissionModes"
                      :disabled="modeWritePending"
                      :labelled-by="domId('permission-mode-label')"
                      :described-by="domId('permission-mode-note')"
                      @select="selectPermissionMode"
                    />
                    <p v-if="!isBridgeMode(chat.mode)" class="permission-modes__unknown">{{ t('Current mode is unknown.') }}</p>
                    <!-- One calm line; the full rule is the control's description
                         and the line's tooltip. -->
                    <p class="permission-modes__note" :title="t(MODE_CHANGE_NOTE)">
                      <span aria-hidden="true">{{ t('Applies to your next message, not a reply already running.') }}</span>
                      <span :id="domId('permission-mode-note')" class="sr-only">{{ t(MODE_CHANGE_NOTE) }}</span>
                    </p>
                    <p v-if="modeWritePending" class="permission-modes__status" role="status">{{ t('Saving permission mode… Sending from this composer is paused.') }}</p>
                  </div>
                </div>
              </template>
            </ComposerModelPicker>
            <!-- A chat's own loops, beside its model: the loop's end and runs left,
                 and a menu to open it in Automations or stop it. Renders nothing
                 when the chat has no loop. -->
            <ChatLoopChip :chat-id="chat.chat_id" :archived="chat.archived" />
            <input ref="attachInput" class="composer-attach-input" type="file" multiple hidden @change="handleFileSelect" />
            <!-- One paperclip for both ways in: a copy uploads, use in place
                 hands over a path. A browser cannot see a path, so it stays a
                 direct file picker there. -->
            <ComposerAttachButton
              :in-place-available="dropHostKind === 'native'"
              @copy="openAttachPicker"
              @in-place="pickInPlace"
            />
            <ComposerActivity
              :chat-id="chatId"
              :agents="runningWork.agents"
              :shells="runningWork.shells"
              :now="nowTs"
            />
            <span v-if="inputText.trim()" class="composer-kbd" aria-hidden="true"><kbd>{{ sendChordLabel }}</kbd> {{ t('send') }}</span>
            <template v-if="!voiceDockOpen">
              <!-- While streaming: empty composer → stop; any draft → queue. -->
              <ChatVoiceButtons
                v-if="showVoiceButtons"
                :has-draft="hasMessageText || view.isStreaming"
                :secondary="hasComposerContent"
                :dictating="voice.inline"
                :cancel-only="voice.preparing || voice.finishing"
                :available="!voiceState.loading && !voice.micBusy"
                :can-start-voice="voice.voiceModeAvailable"
                @dictate="voice.inline ? voice.submit() : startDictation()"
                :paused="voice.dictationPaused" @resume="voice.resumeDictation"
                @cancel="voice.requestEnd"
                @start="voice.start()"
              />
              <button
                v-if="!showVoiceButtons || voice.inline || hasComposerContent || view.isStreaming"
                class="send-btn"
                :class="{ 'is-stop': showStopAction }"
                :disabled="!showStopAction && !canSend"
                :title="primaryActionTitle"
                :aria-label="primaryActionLabel"
                @mousedown="keepKeyboardForSend"
                @click="primaryAction"
              >
                <svg v-if="showStopAction" class="stop-icon" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" /></svg>
                <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 14-7-4 14-3-6z" /><path d="M12 13 19 5" /></svg>
              </button>
            </template>
            <span ref="voiceActionsTarget" class="voice-actions-target"></span>
          </div>
        </ComposerSurface>
        <ChatVoiceDock
          v-if="voiceDockOpen"
          :mac="voice.supportsManual ? voice : undefined"
          :phase="voice.phase"
          :levels="voice.levels"
          :caption="voice.caption"
          :marking="voice.marking || (view.isStreaming && isNearBottom)"
          :muted="voice.muted"
          :text-target="voiceTextTarget"
          :actions-target="voiceActionsTarget"
          @hold="voice.hold"
          @follow-up="voice.dictateFollowUp"
          @mute="voice.mute"
          @end="voice.requestEnd"
          @submit="voice.submit"
          @interrupt="voice.interrupt"
        />
      </template>
    </div>
    </div>

    <!-- Chat details. One panel at every width: in place against the pane's
         right edge when there is room, and over the chat as a drawer when
         there is not — the same stacked sections either way, read by
         scrolling, with one close button. -->
    <aside
      v-if="railShown || drawerShown"
      :id="domId('chat-work-rail')"
      ref="railEl"
      class="chat-rail"
      :class="{ 'chat-rail--drawer': drawerShown }"
      :role="drawerShown ? 'dialog' : undefined"
      :aria-modal="drawerShown ? 'true' : undefined"
      :aria-labelledby="domId('chat-work-rail-title')"
    >
      <div class="chat-rail-head">
        <h2 :id="domId('chat-work-rail-title')" class="rail-title">{{ t('Chat details') }}</h2>
        <button
          ref="railHideButton"
          type="button"
          class="btn-icon chat-rail-hide"
          aria-expanded="true"
          :aria-controls="domId('chat-work-rail')"
          :aria-label="t('Hide chat details')"
          :title="t('Close chat details')"
          @click="closeDetails"
        ><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg></button>
      </div>
      <!-- Where this chat came from, above everything else: the automation that
           runs here, the board task a delegated chat works on (and tasks it is
           linked to), and, for the one app-owned chat, the conversation its
           memory pass is distilling. Cadence and controls live on the
           automation's own page. -->
      <section v-if="originShown" class="cd-section cd-block chat-rail-origin" :aria-labelledby="domId('chat-rail-origin')">
        <div class="cd-head"><h3 :id="domId('chat-rail-origin')" class="cd-heading">{{ t('Origin') }}</h3></div>
        <div class="cd-rows">
          <router-link
            v-for="s in chatSchedules"
            :key="`rail-sched-${s.schedule_id}`"
            :to="`/schedules/${s.schedule_id}`"
            class="cd-row cd-row--link chat-rail-origin-row"
          >
            <AppIcon class="cd-icon" name="clock" />
            <span class="cd-main">
              <span class="cd-primary">{{ s.title || t('Automation') }}</span>
              <span class="cd-detail">{{ isOwnedLoop(s) ? t('Loop · {summary}').replace('{summary}', () => loopEndsLabel(s, Date.now())) : t('Automation') }}</span>
            </span>
            <span class="cd-trail" aria-hidden="true"><AppIcon name="arrow" /></span>
          </router-link>
          <TaskOriginNote v-if="taskOriginShown" :chat="chat" @marked-done="archiveAfterTaskDone" />
          <ChatUnsureOrigin v-if="chat.unsure_discussion" :chat-id="chat.chat_id"
            :workspace="project?.workspace ?? ''" :archived="chat.archived" />
          <button v-if="memoryPassOrigin" type="button" class="cd-row cd-row--link chat-rail-memory" @click="openMemoryPassSource">
            <AppIcon class="cd-icon" name="spark" />
            <span class="cd-main">
              <span class="cd-primary">{{ memoryPassOrigin.title }}</span>
              <span class="cd-detail">{{ t('Memory insight') }}</span>
            </span>
            <span class="cd-trail" aria-hidden="true"><AppIcon name="arrow" /></span>
          </button>
        </div>
      </section>
      <!-- Actions that leave the panel for another surface. Every chat has
           them, repository or not: Terminal, and Browse files (the folder
           browser at the chat's workspace folder). -->
      <section class="cd-section cd-block chat-rail-open" :aria-labelledby="domId('chat-rail-open')">
        <div class="cd-head"><h3 :id="domId('chat-rail-open')" class="cd-heading">{{ t('Open') }}</h3></div>
        <div class="cd-rows">
          <div class="chat-rail-terminal">
            <BrowserTerminalButton :chat-id="chat.chat_id" variant="row" />
          </div>
          <button type="button" class="cd-row cd-row--link chat-rail-browse" :aria-label="t('Browse files')" @click="openWorkspaceFolder">
            <AppIcon class="cd-icon" name="folder" />
            <span class="cd-main">
              <span class="cd-primary">{{ t('Browse files') }}</span>
              <span class="cd-detail">{{ t('Folders in this workspace') }}</span>
            </span>
            <span class="cd-trail" aria-hidden="true"><AppIcon name="arrow" /></span>
          </button>
        </div>
      </section>
      <!-- The linked repository; the header's `code` badge opens here. -->
      <div v-if="project?.repo" ref="railRepoEl" class="chat-rail-repo cd-block" tabindex="-1">
        <ChatRepoSection
          :repo="project.repo"
          :location="chat.repo_location ?? null"
          :chat-id="chat.chat_id"
          :eligible="!chat.archived"
        />
      </div>
      <!-- What the agent is given. The project also lives here on wide panes;
           the header only names it when this rail is hidden. -->
      <div class="chat-rail-agent-context cd-block">
        <AgentContextSection
          :project="project"
          :context-pct="contextPct"
          :has-session="Boolean(chat.session_id)"
          :previous="contextUsage.previous"
          :compacted="contextUsage.compacted"
          :context-used="contextUsage.used"
          :context-size="contextUsage.size"
          :compacting="compacting"
          :compact-disabled="compactDisabled"
          @open-file="openInspectorFile"
          @compact="compactContext"
        />
      </div>
      <section v-if="railTools.length" class="cd-section cd-block chat-rail-tools" :aria-labelledby="domId('chat-rail-tools')">
        <div class="cd-head">
          <h3 :id="domId('chat-rail-tools')" class="cd-heading">{{ t('Skills and MCP') }}</h3>
          <span class="cd-count">{{ railTools.length }}</span>
        </div>
        <div class="cd-rows">
          <div v-for="tool in shownTools" :key="`${tool.kind}-${tool.name}`" class="cd-row chat-rail-tool" :title="tool.tools?.join(', ')">
            <AppIcon class="cd-icon" :name="tool.kind === 'skill' ? 'skill' : 'plug'" />
            <span class="cd-main">
              <span class="cd-primary">{{ tool.name }}</span>
              <span class="cd-detail">{{ tool.kind === 'skill' ? t('Skill') : t('MCP server') }}</span>
            </span>
            <span v-if="tool.count > 1" class="cd-trail cd-value" :title="t('{n} calls').replace('{n}', String(tool.count))">×{{ tool.count }}</span>
          </div>
        </div>
        <button
          v-if="railTools.length > RAIL_LIST_MAX"
          type="button"
          class="cd-action cd-more"
          :aria-expanded="railShowAll.tools"
          @click="railShowAll.tools = !railShowAll.tools"
        >{{ railShowAll.tools ? t('Show fewer') : t('Show all {n}').replace('{n}', String(railTools.length)) }}</button>
      </section>
      <section v-if="railFiles.length" class="cd-section cd-block chat-rail-files" :aria-labelledby="domId('chat-rail-files')">
        <div class="cd-head">
          <h3 :id="domId('chat-rail-files')" class="cd-heading">{{ t('Files') }}</h3>
          <span class="cd-count">{{ railFiles.length }}</span>
        </div>
        <div class="cd-rows">
          <ChatOutputRow
            v-for="file in shownFiles"
            :key="file.file_path"
            class="chat-rail-file"
            :output="file"
            @open-file="openInspectorFile"
          />
        </div>
        <button
          v-if="railFiles.length > RAIL_LIST_MAX"
          type="button"
          class="cd-action cd-more"
          :aria-expanded="railShowAll.files"
          @click="railShowAll.files = !railShowAll.files"
        >{{ railShowAll.files ? t('Show fewer') : t('Show all {n}').replace('{n}', String(railFiles.length)) }}</button>
      </section>
    </aside>
    </div>

  </div>
</template>

<script setup lang="ts">
import { readHistory, type HistoryPage, type ChatEvent } from '../lib/agUi'
import { t } from '../i18n'
import { ref, computed, defineAsyncComponent, h, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { captureSendLift, takeHomeLift } from '../lib/sendLift'
import { playSendLift } from '../lib/playSendLift'
import { useRouter } from 'vue-router'
import { useQuickActions } from '../composables/useQuickActions'
import { useResizeObserver } from '@vueuse/core'
import { plainText } from '../lib/searchText'
import { useProjectStore } from '../stores/projects'
import { errorMessage } from '../lib/errorMessage'
import { nativeHaptic } from '../lib/pwaPlatform'
import { isLandingLandmarkFocus } from '../lib/landingFocus'
import { isApplePlatform } from '../lib/platform'
import { useKeyboardSettings } from '../composables/useKeyboardSettings'
import { memoryPassChatId, memoryPassSource } from '../lib/memoryPass'
import { isCareChat } from '../lib/automationWorkspace'
import { useFileViewerStore } from '../stores/fileViewer'
import { useTerminalStore } from '../stores/terminal'
import AgentContextSection from './AgentContextSection.vue'
import { latestContextUsage } from '../lib/contextUsage'
import ChatTurnActivity from './ChatTurnActivity.vue'
import ChatTranscriptTurns from './ChatTranscriptTurns.vue'
import ChatLiveTurn from './ChatLiveTurn.vue'
import ChatLoopChip from './ChatLoopChip.vue'
import { isOwnedLoop, loopEndsLabel, loopSummary, loopsForChat } from '../lib/loops'
import { ScheduleCard, SubagentCard } from './asyncActivityCards'
import ShellCard from './ShellCard.vue'
import ComposerActivity from './ComposerActivity.vue'
import { NO_RUNNING_WORK } from '../lib/runningWork'
import { composerRunningWork } from '../lib/composerRunningWork'
import { runningShellsLabel } from '../lib/runningShellsLabel'
import { api } from '../lib/api'
import { withoutProviderCatalogs } from '../lib/modelCatalogs'
import { askConfirm } from '../lib/confirm'
import { recordSentPrompt } from '../lib/chatDrafts'
import { splitAttachmentBlock, trimPrompt, type AttachedFile } from '../lib/chatAttachments'
import { dragHasFiles, type DropZone } from '../lib/nativeDrop'
import { useModalFocus } from '../composables/useModalFocus'
import { useArchiveChat } from '../composables/useArchiveChat'
import type { AgentAssetsResponse, RuntimeProvider, ModelsResponse, ChatInfo, ChatMessage } from '../lib/types'
import { useTaskStore } from '../stores/tasks'
import PaneHeader from './PaneHeader.vue'
import TitleRail from './TitleRail.vue'
import ItemTitleRow from './ItemTitleRow.vue'
import { railLeanStyle, railMotionClass, type RailItem } from '../lib/titleRail'
import { DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import QueuedMessageContent from './QueuedMessageContent.vue'
import QueuedMessageMenu from './QueuedMessageMenu.vue'
import ChatHeaderMoreMenu from './ChatHeaderMoreMenu.vue'
import { errorToast } from './errorToast'
import RecentChatList from './RecentChatList.vue'
import { chatActivityRows } from '../lib/chatSwitcher'
import ComposerAttachButton from './ComposerAttachButton.vue'
import ComposerAttachmentChip from './ComposerAttachmentChip.vue'
import ComposerDropOverlay from './ComposerDropOverlay.vue'
import ComposerImageChip from './ComposerImageChip.vue'
import ImageReferenceReview from './ImageReferenceReview.vue'
import ComposerSurface from './ComposerSurface.vue'
// Native quick actions can start capture synchronously after this render.
import ChatVoiceButtons from './ChatVoiceButtons.vue'
import './chatDetails.css'
import ChatOutputRow from './ChatOutputRow.vue'
import { inCodeMode } from '../lib/repo'
import DictationField from './DictationField.vue'
import DictationWave from './DictationWave.vue'
import { useComposerDictation } from '../composables/useComposerDictation'
import { useWindowVoice } from '../composables/useWindowVoice'
import { vLiveInk } from '../lib/liveInk'
import { vDraftMentions } from '../lib/draftMentions'
import { markChatRailArrival, takeChatRailArrival, useChatRail } from '../composables/useChatRail'
import { chatDetailsClosed, rememberChatDetails } from '../lib/chatDetailsPref'
import { useChatView } from '../composables/useChatView'
import { useChatMotion } from '../composables/useChatMotion'
import { useFileMentions, type FileMentionContext } from '../composables/useFileMentions'
import BrowserTerminalButton from './BrowserTerminalButton.vue'
import { chunkError } from './chunkError'
import { actionCopy } from '../lib/chatActions'
import ModelSelector from './ModelSelector.vue'
import ComposerModelPicker from './ComposerModelPicker.vue'
import PermissionModeMenu from './PermissionModeMenu.vue'
import MenuSelect from './MenuSelect.vue'
import { ARCHIVE_ACTION_LABEL } from '../lib/archiveCopy'
import AppIcon from './AppIcon.vue'
import ProviderSignInHint from './ProviderSignInHint.vue'
import ChatProviderLogin from './ChatProviderLogin.vue'
import ChatRetryState from './ChatRetryState.vue'
import { useTaskSignalsStore } from '../stores/taskSignals'
import { isLiveAttemptState } from '../lib/taskRows'
import type { TaskAttemptActionResponse } from '../lib/types'
import { parseTaskHandover, type TaskHandover } from '../lib/taskHandover'
import InjectedPromptCard from './InjectedPromptCard.vue'
import { errorNoticePrompt, parseInjectedPrompt, retryScheduledNotice, sameErrorMessage, type InjectedPrompt } from '../lib/injectedPrompt'
import { linkifyText, type FileMentionTargets } from '../lib/filePaths'
import { isChatId } from '../lib/chatLinks'
import { AGENT_DEFAULT_MODEL, agentPickLabel, displayedModel, modelName, providerForModelSection, providerShortLabel, sectionKeyForProvider, sectionsFromModelsResponse } from '../lib/modelSections'
import { isBridgeMode, type BridgeMode } from '../lib/permissionModes'
import { isChatImageSource, queuedMentionHtml, renderMarkdown as renderSafeMarkdown, renderUserMarkdown as renderSafeUserMarkdown, replyFileLinks } from '../lib/safeMarkdown'
import { managedArtifactId } from '../lib/artifacts'
import { useArtifactIndexes } from '../composables/useArtifactIndex'
import { handleCodeCopyClick, writeClipboard } from '../lib/codeCopy'
import { handleOpenLocalFileClick } from '../lib/openWorkspaceFile'
import { errorQuickAction, isProviderAuthError } from '../lib/errorAttribution'
import { formatTime } from '../lib/time'
import { formatDuration } from '../lib/elapsedTime'
import { localPaint, vFirstText } from '../lib/turnTiming'
import ActivityGlyph from './ActivityGlyph.vue'
import {
  activityLines,
  describeToolStep,
  buildTurnParts,
  collectToolUsage,
  artifactOutput,
  collectTraceOutputs,
  fileCardBasename,
  fileCardDirname,
  fileCardIcon,
  findFinalAnswerIndex,
  isInterruptedTail,
  formatTokenUsage,
  isImageFilePath,
  isSubagentLine,
  liveToolStep,
  permissionActivityLine,
  mergeTraceOutputs,
  type TraceOutput,
} from '../lib/chatActivity'
import { buildForkSnapshot } from '../lib/chatFork'
import { formatCommentLocation, type ChatCommentAnchor } from '../lib/commentContext'
import {
  cleanCommentSelection,
  commentTextMatches,
  commentTextOccurrenceIndex,
  escapeCssAttrValue,
  highlightCommentText,
} from '../lib/commentHighlight'
import { questionAnswerError, questionAnswerIsValid, questionIsActive, type ActiveQuestion } from '../lib/chatQuestions'
import { clampAnchorLeft, clampAnchorTop, commentTriggerDock, commentTriggerStyle } from '../lib/popoverAnchor'
import { useCommentDraftAnchor } from '../composables/useCommentDraftAnchor'
import { useMentionPicker,
  type MentionAgent,
  type MentionChat,
  type MentionFile,
  type MentionProject,
} from '../composables/useMentionPicker'
import { useMentionTasks } from '../composables/useMentionTasks'
import { useChatMentions } from '../composables/useChatMentions'
import { useInlineMentions } from '../composables/useInlineMentions'
import InlineMentionDialog from './InlineMentionDialog.vue'
import { revealHighlightedPickerRow, useSlashCommands } from '../composables/useSlashCommands'
import { useThinkingPreference } from '../composables/useThinkingPreference'
import { useTypeToComment } from '../composables/useTypeToComment'
import { useChatComposer } from '../composables/useChatComposer'
import ChatCommentPopover from './ChatCommentPopover.vue'
import SlashCommandPicker from './SlashCommandPicker.vue'
import { handleAppLinkClick } from '../lib/appLinks'
import { rememberMention, restoreMention } from '../lib/mentionReturn'

// Load the stack and its cards together so reveal runs against mounted controls.
const NeedsYouStack = defineAsyncComponent({
  loader: () => import('./NeedsYouStack.vue'),
  errorComponent: chunkError('Needs you'),
})

// Only chats opened from a task need the handover disclosure. The original
// message stays readable if the optional chunk is unavailable.
const ChatStalledTurn = defineAsyncComponent(() => import('./ChatStalledTurn.vue'))
// The stop clears the silent mark before the restart is over: the card stays until then.
const restartingStalled = ref(false)
const TaskHandoverCard = defineAsyncComponent({
  loader: () => import('./TaskHandoverCard.vue'),
  errorComponent: {
    inheritAttrs: false,
    props: ['prompt'],
    setup: props => () => h('div', { class: 'message user' }, props.prompt),
  },
})

const ArchiveSuggestion = defineAsyncComponent(() => import('./ArchiveSuggestion.vue'))
// Keep the gear interactive while the compact-only menu downloads.
const ComposerOptionsMenu = defineAsyncComponent(() => import('./ComposerOptionsMenu.vue'))
const ListenControls = defineAsyncComponent(() => import('./ListenControls.vue'))
const ChatVoiceDock = defineAsyncComponent(() => import('./ChatVoiceDock.vue'))
const TaskOriginNote = defineAsyncComponent(() => import('./TaskOriginNote.vue'))
const ChatRepoSection = defineAsyncComponent(() => import('./ChatRepoSection.vue'))
// Only discussion chats need the memory finding lookup in their details rail.
const ChatUnsureOrigin = defineAsyncComponent(() => import('./ChatUnsureOrigin.vue'))
// Comment composers mount only when a comment is being written or edited.
const CommentComposePopover = defineAsyncComponent(() => import('./CommentComposePopover.vue'))

/** The footer facts for one turn: when it landed, how long it took, which
 *  model answered and what it cost. Collected across the turn's assistant
 *  messages and rendered once, on the turn's last bubble. */
type TurnMeta = {
  timing?: ChatMessage
  timestamp?: string
  duration_ms?: number
  effective_model?: string
  usage?: Record<string, string>
}

type RenderItemInput =
  | { kind: 'user'; msg: ChatMessage; turnIndex?: number }
  | { kind: 'assistant'; msg: ChatMessage; outputs?: TraceOutput[]; turnIndex?: number; meta?: TurnMeta }
  | { kind: 'system'; msg: ChatMessage }
  | { kind: 'trace'; steps: ChatMessage[]; outputs?: TraceOutput[]; turnIndex?: number }

type RenderItem = RenderItemInput & { key: string }

function renderItemKey(item: RenderItemInput): string {
  switch (item.kind) {
    case 'user':
    case 'assistant':
    case 'system': {
      const m = item.msg
      const ts = m.timestamp || ''
      const content = (m.content || '').slice(0, 60)
      const tool = m.tool_name || ''
      const phase = m.phase || ''
      const file = m.file_path || ''
      const images = (m.images || []).length
      const error = m.is_error ? '1' : '0'
      return `${item.kind}:${ts}:${tool}:${phase}:${file}:${content}:${images}:${error}`
    }
    case 'trace': {
      const firstTs = item.steps[0]?.timestamp || ''
      const lastTs = item.steps[item.steps.length - 1]?.timestamp || ''
      const stepSig = item.steps
        .map(s => `${s.role}:${s.tool_name || ''}:${s.phase || ''}:${(s.content || '').slice(0, 40)}:${s.file_path || ''}:${s.timestamp || ''}`)
        .join('|')
      return `trace:${item.turnIndex ?? 'x'}:${item.steps.length}:${firstTs}:${lastTs}:${stepSig.slice(0, 200)}`
    }
  }
}

function withKey<T extends RenderItemInput>(item: T): T & { key: string } {
  return { ...item, key: renderItemKey(item) }
}

/** Defensive dedup: if two RenderItems would get the same key, disambiguate by
 *  appending a running counter. This should not happen for well-formed history,
 *  but it protects against duplicate server entries or hash collisions. */
function dedupeRenderItemKeys(items: RenderItem[]): RenderItem[] {
  const seen = new Map<string, number>()
  return items.map((item) => {
    let key = item.key
    let count = seen.get(key) || 0
    if (count > 0) {
      key = `${item.key}:dup:${count}`
    }
    seen.set(item.key, count + 1)
    return { ...item, key }
  })
}


// `chatId`: the chat this pane shows; ChatLayout keys the pane by it.
// `filePinned`: a file is docked beside this chat (ChatLayout's split view).
// `beside`: this is the second pane of a split.
// `inactive`: the other pane has the keyboard.
// `riseForInstance`: the layout names the one panel instance whose arrival rise
// is running. Compared against this instance's own token, so a same-id
// replacement never carries the class (#3086).
const props = defineProps<{ chatId: string; filePinned?: boolean; beside?: boolean; inactive?: boolean; riseForInstance?: symbol | null }>()
const emit = defineEmits<{
  close: []
  // The second pane's rail picked another chat: the layout shows it in this pane.
  'select-chat': [chatId: string]
  'open-sidebar': []
  // The title is being pulled down (px), and the pull ended (px, px per ms):
  // the layout moves the pane and decides whether to close.
  pull: [dy: number]
  'pull-end': [dy: number, velocity: number]
  // DOM lifecycle of this instance (not transcript readiness): the layout starts
  // a chat's arrival rise only once the main panel of the selected chat mounts.
  'pane-mounted': [pane: { chatId: string; instance: symbol; beside: boolean }]
  'pane-unmounted': [pane: { chatId: string; instance: symbol; beside: boolean }]
}>()
const paneInstance = Symbol('chat-pane')
const homeArrival = ref(false)
const riseOwned = computed(() => !homeArrival.value && !props.beside && props.riseForInstance === paneInstance)
function onUserBubbleMounted(message: ChatMessage, bubble: unknown) {
  if (props.beside || !(bubble instanceof HTMLElement)) return
  const lift = takeHomeLift(message)
  if (!lift) return
  // The panel rise transforms the whole coordinate system under the copy.
  homeArrival.value = true
  nextTick(() => { if (!bubble.isConnected || !playSendLift(lift, bubble)) homeArrival.value = false })
}
const paneIdentity = () => ({ chatId: props.chatId, instance: paneInstance, beside: !!props.beside })
onMounted(() => emit('pane-mounted', paneIdentity()))
onBeforeUnmount(() => emit('pane-unmounted', paneIdentity()))

const store = useProjectStore()
let unregisterMountedChat: (() => void) | undefined
watch(() => props.chatId, chatId => {
  unregisterMountedChat?.()
  unregisterMountedChat = store.registerMountedChat(chatId)
}, { immediate: true, flush: 'sync' })
onBeforeUnmount(() => { unregisterMountedChat?.() })
const view = useChatView(() => props.chatId)
/** Element ids are per pane: the second pane prefixes its own so aria references stay unique. */
const domId = (name: string) => (props.beside ? `beside-${name}` : name)
const fileViewer = useFileViewerStore()
const { thinkingExpanded, toggleThinking } = useThinkingPreference()
const draftChatId = props.chatId
// The composer, its persisted draft, prompt-history recall and every
// attachment path (paste, drop, native desktop drop, the image picker) live
// in useChatComposer. ChatPanel keeps the send path, the pickers and the
// scroll behaviour, and hands the composable the ids it needs as getters.
const composer = useChatComposer({
  draftChatId,
  liveEditor: () => voice.inline ? inputText : undefined,
  onAttachmentFailure: () => { if (voiceDockOpen.value) voiceAttachmentFailed = true },
  chatId: () => chat.value?.chat_id || '',
  projectId: () => chat.value?.project_id,
  workspace: () => store.activeWorkspace,
  vaultFolder: () => project.value?.vault_folder,
  store,
})
// Native dictation writes into this composer; only its final result lands in
// composer.draft, whose changes are saved synchronously. Its voice session
// connects below, once the state it watches exists.
const composerDictation = useComposerDictation(composer.input, composer.draft, useWindowVoice)
const { inputText, liveInk, startDictation, startComposition, finishComposition, confirmDictationExit } = composerDictation
const inputEl = composer.input
const dragOver = composer.dragOver
const uploads = composer.uploads
const reviewImages = composer.reviewImages
const dropHostKind = composer.dropHost
const hoverZone = composer.hoverZone
const dropOverlay = ref<InstanceType<typeof ComposerDropOverlay>>()
function dropZoneUnder(e: DragEvent): DropZone | null {
  return dropOverlay.value?.zoneAt(e) ?? null
}
function onPanelDragOver(e: DragEvent): void {
  // Only a drag that carries files shows the zones; a dragged chat row or
  // text selection does not.
  if (!dragHasFiles(e.dataTransfer?.types)) return
  handleNativeFileDragEnter()
  hoverZone.value = dropZoneUnder(e)
}
function onPanelDragLeave(e: DragEvent): void {
  if (e.relatedTarget instanceof Node && panelEl.value?.contains(e.relatedTarget)) return
  handleNativeFileDragLeave()
}
function onPanelDrop(e: DragEvent): void {
  void handleDrop(e, dropZoneUnder(e))
}
const {
  autoResize,
  handleDrop,
  handleFileSelect,
  handleNativeFileDragEnter,
  handleNativeFileDragLeave,
  handleNativeFileDrop,
  handlePaste,
  handlePromptHistoryKey,
  pickInPlace,
  removePendingFile,
  removePendingImage,
} = composer
const isContinuing = ref(false)

// Ticks once a second while a turn is streaming, so the live elapsed-time
// labels advance.
const nowTs = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | null = null

// Comments are a written reply even when the textarea itself is empty.
const hasMessageText = computed(() =>
  !!(inputText.value.trim() || view.pendingComments.length || view.pendingChatComments.length))
const hasComposerContent = computed(() =>
  !!(hasMessageText.value || view.pendingImages.length || view.pendingFiles.length))
// Send waits for every upload in flight to settle, so a file is never sent
// before the server has it.
const uploadsInFlight = computed(() => uploads.value.length > 0 || composer.inPlacePending.value > 0)
const modeWritePending = computed(() => (store.pendingChatModeWrites[chat.value?.chat_id || ''] || 0) > 0)
// A Mac take can supply the entire message only after Send asks for its final.
const hasMessageOrRecording = computed(() => hasComposerContent.value || voice.inline)
const canSend = computed(() => !reviewImages.value && !modeWritePending.value && hasMessageOrRecording.value && !uploadsInFlight.value && !voice.preparing)
// Empty composer while a turn is in flight → stop; otherwise the same
// button queues/sends the draft.
const showStopAction = computed(() => view.isStreaming && !hasMessageOrRecording.value)
const composerBarEl = ref<HTMLElement | null>(null)
const voiceTextTarget = ref<HTMLElement | null>(null)
const voiceActionsTarget = ref<HTMLElement | null>(null)
// The one hidden picker both the Attach menu's copy choice and the browser's
// direct Attach button open.
const attachInput = ref<HTMLInputElement | null>(null)
function openAttachPicker(): void {
  attachInput.value?.click()
}
const primaryActionTitle = computed(() => {
  if (showStopAction.value) return t('Stop')
  if (modeWritePending.value) return t('Wait for the permission mode to save')
  if (uploadsInFlight.value) return t('Wait for the upload to finish')
  if (view.isStreaming) return t('Queue message (sends when current turn finishes)')
  return t('Send')
})
const primaryActionLabel = computed(() => {
  if (showStopAction.value) return t('Stop generation')
  if (modeWritePending.value) return t('Wait for the permission mode to save')
  if (uploadsInFlight.value) return t('Wait for the upload to finish')
  if (view.isStreaming) return t('Queue message')
  return t('Send message')
})
function primaryAction() {
  if (showStopAction.value) {
    store.stopChat(chat.value.chat_id)
    return
  }
  if (send() && touchKeyboard()) inputEl.value?.blur()
}

// Slash-command picker: the composable owns the trigger, matches and text
// surgery; the watcher below reloads for the pane's provider and project.
const slash = useSlashCommands({ draft: inputText, input: inputEl })
const messagesEl = ref<HTMLElement>()
const messagesContentEl = ref<HTMLElement>()
const editingTitle = ref(false)
const titleValue = ref('')
const titleInputEl = ref<HTMLInputElement | null>(null)
const chat = computed(() => view.chat!)
const titleRail = useChatRail(() => view.chat?.chat_id ?? '', props.beside ? id => emit('select-chat', id) : undefined)
const titleRailOn = computed(() => titleRail.items.value.length > 1)
// Mid-swipe the transcript leans toward the next chat (a quarter of the strip's
// travel, fading); a panel opened from the rail slides its transcript in from that side.
const railLean = ref(0)
const railArrival = ref<-1 | 1 | 0>(takeChatRailArrival(props.beside))
const titleRailRef = ref<InstanceType<typeof TitleRail> | null>(null)
async function onTitleRailSelect(id: string): Promise<void> {
  try {
    await titleRail.select(id)
  } catch {
    railLean.value = 0
  }
}
// The rail slides the neighbour in before switching, like a swipe; without it mounted, step directly.
function selectAdjacentChat(direction: -1 | 1): boolean {
  if (!titleRailOn.value) return false
  return titleRailRef.value ? titleRailRef.value.slide(direction) : titleRail.step(direction)
}

// Recently opened on this pane's title, for the shortcut. Declines while the
// title is being renamed: the rail is not mounted then.
function openRecentChats(): boolean {
  if (editingTitle.value || !titleRailRef.value) return false
  return titleRailRef.value.openRecents()
}

// The needs-you actions this chat holds that have a card. A kind with no copy
// yet has no card, so a half card never renders.
const needsYouActions = computed(() => {
  const current = chat.value
  if (!current || current.archived) return []
  return (store.chatActions[current.chat_id] ?? []).filter(a => actionCopy(a) !== null)
})

// WebKit can focus a tabindex="-1" group when a tapped button disappears.
// On touch, leave the toolbar itself unfocusable. If a keyboard user loses
// a focused card, land on a real control without opening the soft keyboard.
function restoreComposerFocus(held: HTMLElement): void {
  const touch = touchKeyboard()
  if (touch && !held.querySelector(':focus-visible') && !held.matches(':focus-visible')) return
  void nextTick(() => {
    if (touch) {
      composerBarEl.value?.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true })
    } else if (window.innerWidth >= COMPOSER_FOCUS_MIN_WIDTH) {
      inputEl.value?.focus({ preventScroll: true })
    } else {
      composerBarEl.value?.focus({ preventScroll: true })
    }
  })
}

watch(
  () => needsYouActions.value.map(a => a.id),
  (ids) => {
    const held = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.needs-you-card')
    if (!held || ids.includes(held.dataset.actionId ?? '')) return
    restoreComposerFocus(held)
  },
  { flush: 'pre' },
)

const archivePostprocess = computed(() => store.chatPostprocess(chat.value.chat_id))
// The memory pass this chat spawned, recorded on its own postprocess record.
// Present from the
// moment the pass is enqueued, so the link works while it is still running and
// after the pass is archived.
const archiveMemoryPassChatId = computed(() => memoryPassChatId(archivePostprocess.value))
function openMemoryPass(): void {
  if (archiveMemoryPassChatId.value) void store.switchChat(archiveMemoryPassChatId.value)
}

/**
 * The conversation this chat is a memory pass for, or null when the chat is an
 * ordinary one. The pass is the app's own chat in a project the sidebar hides
 * and the tiers do not list, so nothing else on the surface says what it is or
 * which conversation it belongs to. Null rather than an empty title, because a
 * pass whose source was deleted still needs a row on Home and a composer here,
 * and a bare "memory insight" line with nothing to open is worse than none.
 */
const memoryPassOrigin = computed<{ chatId: string; title: string } | null>(() => {
  const source = memoryPassSource(chat.value)
  if (!source) return null
  const title = chat.value.memory_source?.title || source.title
  if (!title) return null
  return { chatId: source.chatId, title }
})

/**
 * A delegated chat's first message, read back as the task that was handed
 * over, or null. Only for a chat the engine stamped as a task delegation, only
 * its first user message, and only when that message carries the fenced
 * description `build_prompt` writes; anything else renders as typed.
 */
const taskHandover = computed<{ msg: ChatMessage; handover: TaskHandover } | null>(() => {
  if (chat.value.helper?.kind !== 'task_delegation' || chat.value.helper.existing_chat) return null
  const msg = view.activeMessages.find(m => m.role === 'user')
  if (!msg) return null
  const handover = parseTaskHandover(msg.content)
  return handover ? { msg, handover } : null
})

/** Engine-written user turns (wakes, automation runs, resumes, webhooks, update
 *  tasks) and a retried request, keyed by message identity like taskHandover. */
const injectedPrompts = computed(() => {
  const map = new Map<ChatMessage, InjectedPrompt>()
  for (const m of view.activeMessages) {
    // A user turn the engine wrote, or the system row the backend draws for a
    // background shell the provider ran itself.
    if (m.role !== 'user' && !(m.role === 'system' && (m.origin === 'background_run' || m.origin === 'compaction' || m.origin === 'handover'))) continue
    const parsed = parseInjectedPrompt(m.content, m.origin, m.sent_context)
    if (parsed) map.set(m, parsed)
  }
  return map
})

// The source is archived, so the transcript is the only thing it can open. The
// browser's chat list holds active chats only, so the path comes from the pass's
// own `memory_source`, which the engine sends on the row.
function openMemoryPassSource(): void {
  const archivePath = chat.value.memory_source?.archive_path
  if (archivePath) void fileViewer.open(archivePath)
}
/** Chat details › Open › Browse files: the folder browser at the chat's workspace folder. */
function openWorkspaceFolder(): void {
  void fileViewer.openFolder('', chat.value?.chat_id || '')
}

const queueEditNotice = ref('')

// Keep the next message visible and use the total to reveal the rest.
const QUEUE_FOLD_AT = 2
const dockExpanded = ref(false)
const queueFolds = computed(() => view.currentQueued.length >= QUEUE_FOLD_AT)
watch(queueFolds, folds => {
  if (folds) return
  const focused = panelEl.value?.querySelector<HTMLElement>('.queued-toggle:focus')
  if (focused) restoreComposerFocus(focused)
})
const visibleQueued = computed(() =>
  queueFolds.value && !dockExpanded.value ? view.currentQueued.slice(0, 1) : view.currentQueued,
)

// Entries that "Send all now" combines, in list order.
const waitingIds = computed(() => view.currentQueued.map(q => q.id))
const canSendAll = computed(() => !view.isStreaming && !view.currentQueued.some(q => q.settling))
const queueCountLabel = computed(() => t('{n} queued').replace('{n}', String(view.currentQueued.length)))
const hiddenHeldCount = computed(() => view.isStreaming && !dockExpanded.value
  ? view.currentQueued.filter((q, i) => i > 0 && q.held).length : 0)

// When the chip that holds focus leaves the visible rows (it was sent, removed
// or hidden by collapsing the queue), focus would fall to <body>. Hand it to the composer instead.
watch(
  () => visibleQueued.value.map(q => q.id),
  (ids) => {
    const held = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.queued-chip')
    const id = held?.dataset.queueId
    if (!held || !id || ids.includes(id)) return
    restoreComposerFocus(held)
  },
  { flush: 'pre' },
)

function queuedExcerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 40 ? `${flat.slice(0, 40)}…` : flat
}

// The clicked button is replaced once the chip changes state, which would drop
// keyboard focus to the page. Hand it to the chip (or the composer when the
// chip is gone) so the next Tab starts from a sensible place.
function sendNow(event: Event, ids: string[]) {
  const chip = (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>('.queued-chip') ?? null
  store.sendQueuedNow(chat.value.chat_id, ids)
  void nextTick(() => {
    if (chip?.isConnected) chip.focus()
    else inputEl.value?.focus()
  })
}

function startEditQueue(entry: { id: string; text: string; images?: string[] }) {
  if (inputText.value || view.pendingImages.length || view.pendingFiles.length || view.pendingComments.length || view.pendingChatComments.length) {
    queueEditNotice.value = t('Please delete the current draft and remove its attachments before editing a queued message.')
    return
  }
  if (!store.requestQueuedEdit(chat.value.chat_id, entry.id)) {
    queueEditNotice.value = t('Could not move the queued message. Check the connection and try again.')
    return
  }
  queueEditNotice.value = ''
}

watch(() => store.queueTakeFailures[chat.value.chat_id], () => {
  queueEditNotice.value = t('Could not move the queued message. It may already have been sent.')
})
// The engine has already taken the entry out of the queue when it answers, so
// its text lives only in the take receipt until this applies it. A draft that
// appeared while the take was in flight is never overwritten: the receipt is
// kept unacknowledged and the message lands as soon as the composer is empty
// again, which is what the notice asks for.
watch(
  () => [chat.value.chat_id, store.pendingQueueTakes[chat.value.chat_id]?.length,
    inputText.value, view.pendingImages.length, view.pendingFiles.length, view.pendingComments.length,
    view.pendingChatComments.length] as const,
  () => {
    const chatId = chat.value.chat_id
    const entry = store.pendingQueueTakes[chatId]?.[0]
    if (!entry) return
    if (inputText.value || view.pendingImages.length || view.pendingFiles.length || view.pendingComments.length || view.pendingChatComments.length) {
      queueEditNotice.value = t('“{message}” was taken out of the queue. Delete the current draft and its attachments to edit it.')
        .replace('{message}', () => queuedExcerpt(entry.text))
      return
    }
    // A queued message that carried staged files gets its chips back, not its raw block.
    const restored = splitAttachmentBlock(entry.text)
    const files: AttachedFile[] = restored.attachments.flatMap(a => (a.ref ? [{ ref: a.ref, name: a.name }] : []))
    if (files.length && files.length === restored.attachments.length) {
      inputText.value = restored.text
      store.addPendingFiles(chatId, files)
    } else {
      inputText.value = entry.text
    }
    if (entry.images?.length) store.addPendingImageRefs(chatId, entry.images)
    store.ackQueuedEdit(chatId, entry.entry_id)
    store.pendingQueueTakes[chatId] = store.pendingQueueTakes[chatId].slice(1)
    queueEditNotice.value = ''
    void nextTick(() => {
      composer.autoResize()
      inputEl.value?.focus({ preventScroll: true })
    })
  },
  { immediate: true },
)

const taskStore = useTaskStore()
// Automations linked to this chat: either the chat carries a schedule_id
// backlink (project schedules, stamped at creation) or the automation pins
// this chat via web_chat_id (fixed-chat schedules, and every interval entry
// that replaced a loop). Durable across runs because each run stamps the
// backlink on the chat.
const chatSchedules = computed(() => {
  const cid = chat.value?.chat_id
  const sid = chat.value?.schedule_id
  return taskStore.schedules.filter(s =>
    (sid && s.schedule_id === sid) || (cid && s.web_chat_id === cid),
  )
})

const injectedSchedule = computed<{ id: string; title: string } | null>(() => {
  const linked = chatSchedules.value[0]
  const id = linked?.schedule_id || chat.value.schedule_id || ''
  return id ? { id, title: linked?.title || chat.value.schedule_title || t('Automation') } : null
})

// ── Action dock ─────────────────────────────────────────────────────
// Six independent v-if blocks used to stack between the transcript and the
// composer with nothing distinguishing blocking items from status. Now: exactly
// one blocking item expanded by precedence, everything else on one counted
// strip that expands.
//
// Precedence: a permission blocks a tool mid-turn, a question blocks the turn's
// end, so the permission is the tighter deadline and wins.
//
// Staged attachments and the slash-command picker deliberately stay outside the
// dock: both are immediate feedback for something the user just did, and hiding
// them behind a disclosure would make the composer feel unresponsive.
const dockPrimary = computed<'permission' | 'question' | null>(() => {
  if (pendingApprovals.value.length) return 'permission'
  if (activeQuestions.value.length) return 'question'
  return null
})

const visibleApprovals = computed(() =>
  dockExpanded.value ? pendingApprovals.value : pendingApprovals.value.slice(0, 1),
)

interface DockItem {
  key: string
  label: string
  blocking?: boolean
}

// Anything to collapse, or anything already expanded that needs a way back.
const dockStripVisible = computed(() =>
  dockDeferred.value.length > 0
  || (dockExpanded.value && !!dockPrimary.value && (pendingApprovals.value.length > 1
    || activeQuestions.value.length > 0
    || view.currentQueued.length > 0)),
)

const dockDeferred = computed<DockItem[]>(() => {
  const items: DockItem[] = []
  const extraApprovals = pendingApprovals.value.length - 1
  if (!dockExpanded.value && extraApprovals > 0) {
    items.push({ key: 'permissions', label: extraApprovals === 1 ? t('1 more permission') : t('{n} more permissions').replace('{n}', String(extraApprovals)), blocking: true })
  }
  if (!dockExpanded.value && dockPrimary.value === 'permission' && activeQuestions.value.length) {
    items.push({ key: 'question', label: t('a question waiting'), blocking: true })
  }
  if (!dockExpanded.value && dockPrimary.value && view.currentQueued.length) {
    items.push({ key: 'queued', label: queueCountLabel.value })
  }
  return items
})

onMounted(() => {
  // Join the boot read when it is still in flight rather than repeating it.
  if (!taskStore.scheduleLoading) taskStore.fetchSchedules().catch(() => {})
})

const project = computed(() => view.project)
const switcherRows = computed(() => chatActivityRows(store, project.value?.workspace ?? '', chat.value.chat_id))
const activityBadges = computed(() => [
  { kind: 'alert' as const, label: t('Needs you'), count: switcherRows.value.needs.length },
  { kind: 'unread' as const, label: t('To read'), count: switcherRows.value.unread.length },
  { kind: 'working' as const, label: t('Working'), count: switcherRows.value.working.length },
].filter(badge => badge.count > 0))
const { vChatMentions } = useChatMentions(() => project.value?.workspace)
watch([
  () => chat.value?.chat_id,
  () => chat.value?.provider,
  () => chat.value?.project_id,
  () => project.value?.workspace || store.activeWorkspace || '',
  () => project.value?.repo?.path,
  () => project.value?.repo?.missing,
], ([id, provider, , workspace]) => {
  if (id) void slash.load(provider || '', workspace, { chat_id: id })
}, { immediate: true })
// Archived and solitary chats have no swipe neighbours, but use the same title and project row.
const headerItems = computed<RailItem[]>(() => {
  if (titleRailOn.value) return titleRail.items.value
  const { chat_id: id, title, title_status } = chat.value
  const subtitle = project.value?.name ?? ''
  const titlePending = title_status === 'pending'
  const label = [titlePending ? t('Naming conversation') : title, subtitle].filter(Boolean).join(', ')
  return [{ id, title, subtitle, titlePending, label, mark: null }]
})

// The layout a checked mention is confirmed against. Code mode is a project
// linked to a repo, so the repo path is empty outside it; the sidebar's
// workspace is never consulted.
const fileMentionContext = computed<FileMentionContext | null>(() => {
  const c = view.chat
  const p = view.project
  if (!c || !p || p.project_id !== c.project_id) return null
  const location = c.repo_location ?? {}
  return {
    chatId: c.chat_id,
    projectId: c.project_id,
    workspace: p.workspace,
    repoPath: p.repo?.path ?? '',
    repoLocation: {
      path: location.path ?? '',
      exists: location.exists ?? false,
      isWorktree: location.is_worktree ?? false,
      branch: location.branch ?? '',
    },
  }
})

// A turn's duration lives on its closing bubble's footer meta. The Activity
// row sits before that bubble, so look ahead within the same turn.
function turnDurationAfter(index: number): number | undefined {
  for (let j = index + 1; j < renderItems.value.length; j += 1) {
    const next = renderItems.value[j]
    if (next.kind === 'user' || next.kind === 'trace') return undefined
    if (next.kind === 'assistant' && next.meta?.duration_ms) return next.meta.duration_ms
  }
  return undefined
}

// Time · duration · model for a turn's footer, joined without a stray
// leading separator when the first field is missing.
function turnMetaText(meta: { timestamp?: string; duration_ms?: number; effective_model?: string }): string {
  return [
    meta.timestamp ? formatTime(meta.timestamp) : '',
    meta.duration_ms ? formatDuration(meta.duration_ms) : '',
    meta.effective_model || '',
  ].filter(Boolean).join(' · ')
}

// The reply whose action row stays visible: the newest assistant message.

/** Chat details opened as a drawer, on a pane too narrow to show it in place. */
const inspectorOpen = ref(false)
const inspectorTrigger = ref<HTMLButtonElement | null>(null)
const moreMenu = ref<InstanceType<typeof ChatHeaderMoreMenu> | null>(null)
const outputRepoRoots = computed(() => {
  const repo = view.project?.repo
  return [inCodeMode(repo) ? repo.path : '', view.chat?.repo_location?.path ?? ''].filter(Boolean)
})
const artifactIndexes = useArtifactIndexes()
const outputWorkspace = computed(() => project.value?.workspace)
const outputIndex = computed(() => outputWorkspace.value
  ? artifactIndexes.forWorkspace(outputWorkspace.value) : undefined)
const chatArtifacts = computed(() => {
  const id = chat.value?.chat_id
  const owned = outputIndex.value?.items.value?.filter(item => id && item.origin_chat_id === id) ?? []
  return new Map(owned.map(item => [item.id, item]))
})
const railFiles = computed(() => {
  const lists = renderItems.value.map(item =>
    item.kind === 'trace' || item.kind === 'assistant' ? item.outputs : undefined).reverse()
  // Before save results were recorded, the library may be the only evidence.
  // Don't invent a turn for those outputs or replace a newer publication.
  lists.push(Array.from(chatArtifacts.value.values(), item => artifactOutput(item)))
  return mergeTraceOutputs(lists)
})
// Every activity line this chat has produced: its turns and the turn in
// flight. The rail reads skills and MCP tools from it.
const chatActivityLines = computed<string[]>(() => {
  const lines: string[] = []
  const take = (messages: ChatMessage[] | undefined) => {
    for (const m of messages ?? []) {
      if (m.tool_name === '_activity' && m.content) lines.push(...activityLines(m.content))
    }
  }
  for (const item of renderItems.value) {
    if (item.kind !== 'trace') continue
    take(item.steps)
  }
  for (const entry of view.currentTimeline) {
    if (entry.kind === 'tool') lines.push(...activityLines(entry.content))
  }
  return lines
})
const toolUsage = computed(() => collectToolUsage(chatActivityLines.value))

// The rail's lists show the five most recent entries; the rest are one click
// away. Turns are kept in order, so newest-first is the order reversed.
const RAIL_LIST_MAX = 5
const railShowAll = ref({ files: false, tools: false })
watch(() => chat.value?.chat_id, () => { railShowAll.value = { files: false, tools: false } })
const shownFiles = computed(() => railShowAll.value.files ? railFiles.value : railFiles.value.slice(0, RAIL_LIST_MAX))
const railTools = computed(() => [
  ...toolUsage.value.skills.map(skill => ({ ...skill, kind: 'skill' as const, tools: undefined as string[] | undefined })),
  ...toolUsage.value.mcp.map(server => ({ ...server, kind: 'mcp' as const })),
])
const shownTools = computed(() => railShowAll.value.tools ? railTools.value : railTools.value.slice(0, RAIL_LIST_MAX))

// How full the model's context window was at the end of the latest turn, from
// the usage the provider reported (the last model call of that turn). This is
// the transcript's only statement of occupancy: the Chat details rail shows it
// as a meter, because a percentage means nothing without the window's size
// beside it. Providers report it as text ("13.2%"), so parseFloat, not
// Number. Null when it reported none. A compaction newer than the last usage
// hides the figure until the provider reports a new one. A compaction turn
// leaves no reply, so its report comes from the store's live context reports.
const contextUsage = computed(() => latestContextUsage(
  view.activeMessages,
  chat.value ? store.contextReports[chat.value.chat_id] ?? null : null,
))
const contextPct = computed<number | null>(() => contextUsage.value.pct)
const compacting = computed(() => Boolean(
  chat.value && (store.compactRequests[chat.value.chat_id] || store.compactState[chat.value.chat_id]?.running),
))
const compactDisabled = computed(() => view.isStreaming || compacting.value || Boolean(chat.value?.archived))
function compactContext() {
  if (!chat.value || compactDisabled.value) return
  void store.compactChat(chat.value.chat_id)
}

// What the chat is running now (its agents and background shells). Shown beside Send
// whenever something runs, streaming or not, so a background shell keeps its place.
const runningWork = computed(() => (props.chatId ? composerRunningWork(store, props.chatId) : NO_RUNNING_WORK))
const backgroundShells = computed(() => props.chatId ? store.chatRunningShells(props.chatId) : 0)
// The engine can still owe a reply between the last child and the follow-up turn.
const replyPending = computed(() => !!props.chatId && store.chatReplyPending(props.chatId))
const hasRunningWork = computed(() => runningWork.value.agents.length > 0 || backgroundShells.value > 0)

watch(
  () => view.isStreaming || hasRunningWork.value,
  (ticking) => {
    if (ticking && !clockTimer) {
      nowTs.value = Date.now()
      clockTimer = setInterval(() => { nowTs.value = Date.now() }, 1000)
    } else if (!ticking && clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  },
  { immediate: true },
)


// On a pane wide enough for the rail beside a full reading column, Chat
// details is shown in place; narrower, the same panel opens over the chat as
// a drawer. Measured on the panel rather than the window, because the sidebar
// and a pinned file both take width from this pane.
const panelEl = ref<HTMLElement | null>(null)
const chatColumnEl = ref<HTMLElement | null>(null)
const questionCardEl = ref<HTMLElement | null>(null)
const railEl = ref<HTMLElement | null>(null)
const railRepoEl = ref<HTMLElement | null>(null)
const isWidePane = ref(false)
// Chat details steps aside while a file is pinned: the tile is the window on
// the right then, and two docked windows would leave the chat a sliver. It
// comes back on unpin unless the user closed it. The info tab can still
// open it on demand while the file is pinned.
const railOpen = ref(false)
watch(() => props.filePinned, pinned => {
  railOpen.value = !pinned && !chatDetailsClosed()
}, { immediate: true })
const railShown = computed(() => isWidePane.value && railOpen.value)
const drawerShown = computed(() => !isWidePane.value && inspectorOpen.value)
const needsArtifactIndex = computed(() => railShown.value || drawerShown.value || view.activeMessages.some(m =>
  (m.tool_name === '_filecard' && !!managedArtifactId(m.file_path || m.content))
  || (m.role === 'assistant' && /\b[a-f0-9]{32}\b/.test(m.content))))
watch([outputIndex, needsArtifactIndex], ([index, needed]) => {
  if (needed) void index?.load(true)
}, { immediate: true })
let panelObserver: ResizeObserver | null = null
onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !panelEl.value) return
  let lastWidth = -1
  panelObserver = new ResizeObserver(entries => {
    const width = entries[0]?.contentRect.width ?? 0
    isWidePane.value = width > 940
    if (isWidePane.value) inspectorOpen.value = false
    // The prompt's height is sized to its wrapped text; a new width (rotation,
    // a pinned pane) rewraps it, so re-fit or it keeps the old line count.
    if (width !== lastWidth) {
      lastWidth = width
      void nextTick(autoResize)
    }
  })
  panelObserver.observe(panelEl.value)
})
onBeforeUnmount(() => { panelObserver?.disconnect() })

const railHideButton = ref<HTMLButtonElement | null>(null)

/**
 * Show Chat details: in place on a wide pane, as the drawer otherwise. Focus
 * goes to the section the caller names, or to the close button, so it never
 * drops on a trigger that just unmounted. The drawer's focus trap places it,
 * so the named section has to be its initial focus rather than a later move.
 */
type DetailsTarget = 'close' | 'repo'
const detailsTarget = ref<DetailsTarget>('close')
const detailsFocusEl = computed<HTMLElement | null>(() => {
  if (detailsTarget.value === 'repo') return railRepoEl.value ?? railHideButton.value
  return railHideButton.value
})
function showDetails(target: DetailsTarget = 'close') {
  detailsTarget.value = target
  if (!isWidePane.value) {
    // The trap hands focus back to whatever held it on open: make that the
    // trigger, so Escape returns there and not to wherever the click came from.
    inspectorTrigger.value?.focus()
    inspectorOpen.value = true
    return
  }
  railOpen.value = true
  rememberChatDetails(true)
  void nextTick(() => {
    const el = detailsFocusEl.value
    el?.focus()
    if (el && target !== 'close') el.scrollIntoView({ block: 'nearest' })
  })
}
function closeDetails() {
  if (isWidePane.value) { railOpen.value = false; rememberChatDetails(false) }
  else inspectorOpen.value = false
  // The drawer watcher handles both header openers, including Escape.
  if (isWidePane.value || detailsTarget.value !== 'close') void nextTick(() => inspectorTrigger.value?.focus())
}
function toggleWorkDetails() {
  showDetails('close')
}
useModalFocus(railEl, drawerShown, {
  initialFocus: detailsFocusEl,
  canEscape: () => !railEl.value?.querySelector('dialog[open]'),
  onEscape: () => { inspectorOpen.value = false },
})
// Resizing can swap the info button and ⋯ in either direction. After the
// modal releases the background, focus the current header control. Leave
// section-specific openers to their own focus restoration.
watch(drawerShown, (open) => {
  if (open || detailsTarget.value !== 'close') return
  void nextTick(() => {
    const trigger = inspectorTrigger.value
    if (railShown.value) railHideButton.value?.focus()
    else if (trigger && getComputedStyle(trigger).display !== 'none') trigger.focus()
    else moreMenu.value?.focusTrigger()
  })
})

// The browser terminal takes the screen on a narrow pane, and the chat
// details drawer is a modal surface there: while it is up, everything outside
// it is inert, and it claims Escape in the capture phase. The terminal is
// opened from this drawer — its Terminal section carries the button — so
// the drawer steps aside when the terminal opens, rather than leaving a
// dead, inert pane on top of the screen.
const terminal = useTerminalStore()
function openTerminal() {
  if (chat.value) return terminal.openChatTerminal(chat.value.chat_id)
}

watch(() => terminal.visible, (open) => {
  if (open && drawerShown.value) inspectorOpen.value = false
})

async function openInspectorFile(path: string) {
  inspectorOpen.value = false
  await nextTick()
  openFileCard(path)
}

watch(() => chat.value?.chat_id, () => {
  inspectorOpen.value = false
})

const models = ref<string[]>(['haiku', 'sonnet', 'opus', 'fable'])
const providerModels = ref<Record<string, string[]>>({})
const providerDefaults = ref<Record<string, string>>({})
const modelsResponse = ref<ModelsResponse | null>(null)

const thinkingLevels = ref<Record<string, string[]>>({})

const openTraces = ref<Record<string, boolean>>({})
// Outputs disclosure per render item. Collapsed by default: the file list is
// a reference, not part of the reply, and a turn that touched many files used
// to push the answer off screen behind a wall of pills.
const openOutputs = ref<Record<number, boolean>>({})
// Only the live disclosure itself can opt into keeping Activity open.
const liveTraceOpen = ref(false)
const liveBodyAtBottom = ref(true)
const liveTraceBodyEl = ref<HTMLElement>()
// Key of a finished trace held open for a reader; it collapses when
// they return to the bottom.
const pendingCollapseKey = ref<string | null>(null)
// Armed once the reader has actually moved away from the bottom while the
// finished trace is held open; only then does returning to the bottom collapse it.
const pendingCollapseArmed = ref(false)
let lastScrollTop = 0
let lastBodyScrollTop = 0
const copiedMessageKey = ref<string | null>(null)
const forkLoadingKey = ref<string | null>(null)
const commentComposeDraftRef = ref<InstanceType<typeof CommentComposePopover> | null>(null)
const isNearBottom = ref(true)
watch(() => store.lastQueueStart, start => {
  if (!start || start.chatId !== props.chatId || props.inactive || !isNearBottom.value) return
  const row = panelEl.value?.querySelector<HTMLElement>(`[data-queue-id="${CSS.escape(start.entryId)}"]`)
  const lift = row && captureSendLift(row)
  if (!lift) return
  // Capture before Vue removes the queue chip. Let the transcript's normal
  // scroll anchoring settle before measuring the new bubble.
  requestAnimationFrame(() => {
    if (start.chatId !== props.chatId || !isNearBottom.value || props.inactive) return
    const bubble = messagesEl.value?.querySelector<HTMLElement>(`.message.user[data-turn-index="${start.turnIndex}"]`)
    if (bubble) playSendLift(lift, bubble)
  })
})
let messagesResizeObserver: ResizeObserver | null = null
const showScrollBtn = computed(() => Boolean(messagesEl.value && view.activeMessages.length > 0 && !isNearBottom.value))
const showModelPicker = ref(false)
const permissionModes: BridgeMode[] = ['normal', 'auto', 'bypass', 'plan']
// The whole rule behind the picker's one-line note: a change is a chat update,
// so a running reply keeps its settings, and a turn queued (or sent from
// elsewhere) before the write settles may still start with the old ones.
const MODE_CHANGE_NOTE = 'Changes apply to subsequent turns, not the reply already running. Already queued or external turns may start before a change is saved.'
let pickerGeneration = 0
watch(showModelPicker, () => { pickerGeneration += 1 }, { flush: 'sync' })

// Which picker is open. 'normal' is the composer's model chip: a pick there
// only changes the model. 'recovery' is opened from a failed turn - the
// retry card's "Continue with..." or the error bubble's "Switch model" - and
// a pick there retries that turn on the model the user chose.
type PickerMode = 'normal' | 'recovery'

interface RecoveryContext {
  chatId: string
  failureId: string
  errorIdx: number | null
  mode: RecoveryMode
}

const pickerMode = ref<PickerMode>('normal')
const recoveryContext = ref<RecoveryContext | null>(null)
// A recovery stages its thinking level instead of saving it: the level only
// counts if the model the user picks supports it, and the picker stays open
// until a model is picked.
const stagedThinkingLevel = ref<string | null>(null)
// One pick at a time. A second click while the first is still applying must
// not start a second turn.
const modelSelectBusy = ref(false)

const isRecoveryPicker = computed(() => pickerMode.value === 'recovery')

// The chip that reads as chosen: the staged level in a recovery (it belongs
// to the retry, not to the chat yet), the chat's own level otherwise.
const thinkingChipLevel = computed(() => {
  if (pickerMode.value === 'recovery' && stagedThinkingLevel.value !== null) {
    return stagedThinkingLevel.value
  }
  return chat.value?.thinking_level || ''
})

// A recovery belongs to the chat it was opened in: closing the picker,
// switching chat or unmounting drops it, so a later pick cannot retry a turn
// in another conversation.
function resetPickerState() {
  pickerMode.value = 'normal'
  recoveryContext.value = null
  stagedThinkingLevel.value = null
}

watch(() => chat.value?.chat_id, () => {
  pickerGeneration += 1
  resetPickerState()
})

onBeforeUnmount(() => {
  pickerGeneration += 1
  resetPickerState()
})

interface ContextProjectFile {
  path: string
  vault_path: string
  kind: 'markdown' | 'image' | 'text' | 'binary'
  size: number
  mtime: string
}
const projectFiles = ref<ContextProjectFile[]>([])
const mentionAgents = ref<MentionAgent[]>([])
const openableChats = computed<MentionChat[]>(() => {
  const activeProjects = new Map(store.projects.map(item => [item.project_id, item]))
  return store.chats
    .filter(chatItem => !chatItem.archived && chatItem.local !== false
      && !isCareChat(chatItem) && activeProjects.has(chatItem.project_id))
    .map(chatItem => ({
      chat_id: chatItem.chat_id,
      title: chatItem.title,
      project_id: chatItem.project_id,
      project_name: activeProjects.get(chatItem.project_id)?.name,
      workspace: activeProjects.get(chatItem.project_id)?.workspace,
      archived: chatItem.archived,
      local: chatItem.local,
    }))
})
const mentionChats = computed(() => openableChats.value.filter(item => item.workspace === project.value?.workspace))
const mentionProjects = computed<MentionProject[]>(() => store.projects
  .filter(item => item.workspace === project.value?.workspace)
  .map(projectItem => ({
    project_id: projectItem.project_id,
    name: projectItem.name,
    workspace: projectItem.workspace,
  })))
const mentionFiles = computed<MentionFile[]>(() => projectFiles.value.map(file => ({
  path: file.path,
  vault_path: file.vault_path,
})))
const mentionTasks = useMentionTasks(() => project.value?.workspace, () => store.activeWorkspace)
const mentionPicker = useMentionPicker({
  tasks: mentionTasks,
  draft: inputText,
  input: inputEl,
  files: mentionFiles,
  agents: mentionAgents,
  chats: mentionChats,
  projects: mentionProjects,
})
const filteredMentions = mentionPicker.filteredItems
const mentionHighlightIdx = mentionPicker.highlightIndex
const showMentionPicker = mentionPicker.showPicker
const inlineMentions = useInlineMentions({
  workspace: () => project.value?.workspace || '',
  commands: slash.commands,
  agents: mentionAgents,
  projects: mentionProjects,
  files: mentionFiles,
  tasks: mentionTasks,
})

function refreshComposerPickers(): void {
  mentionPicker.refresh()
  slash.refresh()
}

// Both the picker and existing transcript references consume these catalogs.
// Clear on scope change and ignore a late response from the previous pane.
watch(
  [() => project.value?.project_id, () => project.value?.vault_folder],
  async ([id, folder], _, onCleanup) => {
    projectFiles.value = []
    if (!id || !folder) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    try {
      const resp = await fetch(`/api/projects/${encodeURIComponent(id)}/files`, {
        credentials: 'same-origin', signal: controller.signal,
      })
      const files = resp.ok ? await resp.json() : []
      if (!controller.signal.aborted && Array.isArray(files)) projectFiles.value = files
    } catch {
      // A missing catalog leaves file tokens as plain text.
    }
  },
  { immediate: true }
)

const mentionWorkspace = computed(() => project.value?.workspace || store.activeWorkspace || '')
let initialAgents: Promise<void>
watch(mentionWorkspace, (workspace, _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  mentionAgents.value = []
  initialAgents = loadMentionAgents(workspace, () => current)
}, { immediate: true })

async function loadMentionAgents(workspace: string, current: () => boolean): Promise<void> {
  if (!workspace) return
  try {
    const response = await api.get<AgentAssetsResponse>(`/api/agent-assets?workspace=${encodeURIComponent(workspace)}`)
    if (current() && Array.isArray(response.subagents)) mentionAgents.value = response.subagents
  } catch {
    // Mentions are an enhancement; an unavailable asset catalog leaves files usable.
  }
}

// Deduped list of files the agent has written/edited in this chat. Most
// recent occurrence wins for action label; count shows how many times the
// same path was touched.
type TouchedFile = { file_path: string; action: string; count: number; index: number }
const touchedFiles = computed<TouchedFile[]>(() => {
  const byPath = new Map<string, TouchedFile>()
  const msgs = view.activeMessages
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (m.tool_name !== '_filecard') continue
    const fp = m.file_path || m.content
    if (!fp) continue
    const existing = byPath.get(fp)
    if (existing) {
      existing.action = m.action || existing.action
      existing.count += 1
      existing.index = i
    } else {
      byPath.set(fp, { file_path: fp, action: m.action || 'touched', count: 1, index: i })
    }
  }
  // Most recent first.
  return Array.from(byPath.values()).sort((a, b) => b.index - a.index)
})

type ProviderKey = RuntimeProvider
// One bucket per runtime provider: each owns its own auth and its own catalog,
// so the provider *is* the route. (This used to also enumerate the env-injected
// Ollama/OpenRouter/custom routes that ran through the Claude runner.)
type BucketKey = ProviderKey
type TierAlias = 'haiku' | 'sonnet' | 'opus' | 'fable'

// One bucket per registry provider, labelled by the registry's short label.
const BUCKET_DEFS = computed<{ key: BucketKey; label: string }[]>(() =>
  (modelsResponse.value?.providers ?? []).map(item => ({ key: item.id, label: item.short_label })),
)


function toggleTrace(key: string) {
  openTraces.value = { ...openTraces.value, [key]: !openTraces.value[key] }
  if (pendingCollapseKey.value === key) pendingCollapseKey.value = null
}

function toggleOutputs(i: number) {
  openOutputs.value = { ...openOutputs.value, [i]: !openOutputs.value[i] }
}

function toggleLiveTrace() {
  liveTraceOpen.value = !liveTraceOpen.value
  if (liveTraceOpen.value) {
    // The body remounts, so it follows its tail again from the top.
    liveBodyAtBottom.value = true
    lastBodyScrollTop = 0
  }
}

function resetLiveTraceState() {
  liveTraceOpen.value = false
  liveBodyAtBottom.value = true
  pendingCollapseKey.value = null
  pendingCollapseArmed.value = false
  lastBodyScrollTop = 0
}

function onLiveBodyScroll() {
  const el = liveTraceBodyEl.value
  if (!el) return
  // Only upward movement means the reader left the tail; content growth also
  // fires scroll events and must not latch.
  if (el.scrollHeight - el.scrollTop - el.clientHeight <= 4) {
    liveBodyAtBottom.value = true
  } else if (el.scrollTop < lastBodyScrollTop - 1) {
    liveBodyAtBottom.value = false
  }
  lastBodyScrollTop = el.scrollTop
}

// Click on an expanded activity/thinking bubble body collapses it, unless the
// click landed on an interactive descendant (a link, file card/chip,
// inline code, copy button, or anything stopPropagation-bearing).
// Selection drags that happen to end inside the body are ignored so users
// can highlight text without accidentally closing the bubble.
function isInteractiveTraceChild(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('a')) return true
  if (target.closest('button, [role="button"]')) return true
  if (target.closest('.file-card, .answer-outputs')) return true
  if (target.closest('code, pre, kbd')) return true
  return false
}

function onTraceBodyClick(key: string, e: MouseEvent): void {
  if (e.defaultPrevented) return
  if (isInteractiveTraceChild(e.target)) return
  if (window.getSelection()?.toString()) return
  if (openTraces.value[key]) toggleTrace(key)
}

function onLiveTraceBodyClick(e: MouseEvent): void {
  if (e.defaultPrevented) return
  if (isInteractiveTraceChild(e.target)) return
  if (window.getSelection()?.toString()) return
  if (!liveTraceOpen.value) return
  liveTraceOpen.value = false
}

// Only the reader's own input takes the transcript off the bottom. Layout
// lowers the offset too: a row that shrinks clamps it, and when the live turn
// grows before the next frame the view is left short of the newest message.
// That is not the reader leaving, so the bottom keeps following.
const READER_SCROLL_MS = 600
let readerScrollUntil = 0
let readerPointerHeld = false
function noteReaderScroll() {
  readerScrollUntil = performance.now() + READER_SCROLL_MS
}
function onReaderWheel(event: WheelEvent) {
  // A downward gesture at the end cannot explain a later drop in scrollTop.
  if (event.deltaY < 0) {
    noteReaderScroll()
    // WebKit can deliver the passive wheel after the resulting scroll.
    if (messagesEl.value && messagesEl.value.scrollTop < lastScrollTop - 1) checkScroll()
  } else if (event.deltaY > 0) readerScrollUntil = 0
}
// A scrollbar drag scrolls with the pointer held and no wheel or touch event.
function holdReaderPointer() {
  readerPointerHeld = true
  noteReaderScroll()
}
function releaseReaderPointer() {
  if (!readerPointerHeld) return
  readerPointerHeld = false
  noteReaderScroll()
}
function readerIsScrolling() {
  return readerPointerHeld || performance.now() < readerScrollUntil
}

function checkScroll() {
  const el = messagesEl.value
  if (!el) return
  const threshold = 4
  const movedUp = el.scrollTop < lastScrollTop - 1 && readerIsScrolling()
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= threshold
  isNearBottom.value = atBottom || (isNearBottom.value && !movedUp)
  // Keep the last confirmed tail until input explains the displacement or
  // layout settles. Otherwise a late wheel sees no upward movement.
  if (atBottom || !isNearBottom.value) lastScrollTop = el.scrollTop
  const collapseKey = pendingCollapseKey.value
  if (collapseKey !== null && !view.isStreaming) {
    if (!isNearBottom.value) {
      pendingCollapseArmed.value = true
    } else if (pendingCollapseArmed.value) {
      openTraces.value = { ...openTraces.value, [collapseKey]: false }
      pendingCollapseKey.value = null
      pendingCollapseArmed.value = false
      nextTick(stickToBottomIfNeeded)
    }
  }
  onChatScrollReanchor()
  // Paginated history: near the top of a windowed timeline, pull the older
  // page in. The store's loadingOlder flag debounces repeat fires.
  // A layout reset can expose zero even after loading ends. While following
  // the tail, only auto-fill a short, already rendered page.
  const shortPage = el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + threshold
  if (!blockingHistoryLoad.value && el.scrollTop <= 80 &&
      (!isNearBottom.value || (shortPage && el.querySelector('.message')))) {
    const chatId = props.chatId
    if (chatId && store.canLoadOlderByChat[chatId] && !store.isLoadingOlderByChat[chatId]) {
      void loadOlderAnchored()
    }
  }
}

// Prepend an older history page while keeping the viewport anchored to the
// rows the user is looking at: compensate for the height the prepend adds.
const anchoringOlder = new Set<string>()
async function loadOlderAnchored() {
  const el = messagesEl.value
  const chatId = props.chatId
  // The store finishes before Vue's scroll watchers. Until the new height
  // has been compensated they still see scrollTop 0 and request another
  // page, counting the second prepend twice.
  if (!el || !chatId || anchoringOlder.has(chatId)) return
  anchoringOlder.add(chatId)
  const prevHeight = el.scrollHeight
  try {
    await store.loadOlderMessages(chatId)
    await nextTick()
    if (messagesEl.value === el && props.chatId === chatId) el.scrollTop += el.scrollHeight - prevHeight
  } finally {
    anchoringOlder.delete(chatId)
  }
}

function expandLazyStep(step: { i?: number }): void {
  const chatId = props.chatId
  if (!chatId || typeof step.i !== 'number') return
  void store.expandMessagePart(chatId, step.i)
}

function scrollToBottom() {
  if (messagesEl.value) {
    messagesEl.value.scrollTop = messagesEl.value.scrollHeight
    lastScrollTop = messagesEl.value.scrollTop
  }
  isNearBottom.value = true
}

let tailCheckPending = false
// Scroll after layout when we're already following the tail. Call checkScroll
// only after scrolling — running it first clears isNearBottom when new content
// just grew the list (user bubble, streaming indicator, etc.).
function stickToBottomIfNeeded() {
  // ResizeObserver can run before the scroll event. Give a reader who has
  // already moved upward the same chance to leave the tail in that frame.
  const el = messagesEl.value
  if (el && el.scrollTop < lastScrollTop - 1) {
    checkScroll()
    // A stream update can land between the scroll and the passive wheel.
    // Give input one frame to arrive before correcting an unexplained drop.
    if (isNearBottom.value && el.scrollTop < lastScrollTop - 1) {
      if (!tailCheckPending) {
        tailCheckPending = true
        requestAnimationFrame(() => {
          tailCheckPending = false
          if (messagesEl.value !== el || !isNearBottom.value) return
          checkScroll()
          if (isNearBottom.value) scrollToBottom()
        })
      }
      return
    }
  }
  if (!isNearBottom.value) return
  scrollToBottom()
}

const pendingApprovals = computed(() => {
  const id = props.chatId
  if (!id) return []
  return store.pendingPermissions[id] || []
})
const permissionSubmission = computed(() => {
  const id = props.chatId
  return id ? store.permissionSubmissions[id] : undefined
})
function permissionSubmittingFor(requestId: string, sessionId = '') {
  const submission = permissionSubmission.value
  return submission?.requestId === requestId
    && (!sessionId || !submission.sessionId || submission.sessionId === sessionId)
    && submission.pending === true
}
function permissionErrorFor(requestId: string, sessionId = '') {
  const submission = permissionSubmission.value
  return submission?.requestId === requestId
    && (!sessionId || !submission.sessionId || submission.sessionId === sessionId)
    ? submission.error
    : ''
}

// The backend's `message` field is almost always the templated
// "Approve use of {tool_name}?", which just repeats the tool-name badge shown
// right next to it. Only surface it when it carries something else.
function permissionReason(p: { tool_name: string; message: string }) {
  return p.message && p.message !== `Approve use of ${p.tool_name}?` ? p.message : ''
}

// tool_input is opaque server text — usually compact JSON, sometimes a bare
// shell command or reason sentence. Pretty-print only when it parses;
// otherwise fall back to showing it verbatim rather than guessing at structure.
function formatToolInput(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

// Split a tool input into `key: value` rows for the approval card. Returns
// null when the payload isn't a plain object (bare command string, array,
// truncated JSON) so the caller keeps the verbatim <pre> fallback. Nested
// values are re-serialized compactly — the card is a "what am I approving"
// glance, not a debugger.
function permissionArgs(raw: string): { key: string; value: string }[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rows = Object.entries(parsed as Record<string, unknown>).map(([key, value]) => ({
    key,
    value:
      typeof value === 'string'
        ? value
        : value === null || value === undefined
          ? String(value)
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value),
  }))
  return rows.length ? rows : null
}

// AskUserQuestion picker. The headless CLI can't render the SDK's built-in
// picker, so the model's tool call lands with an empty result; the PWA owns
// the actual UI here. `questionAnswers` holds the user's in-progress
// selections keyed by chat_id + question index; cleared along with
// `activeQuestions` when sendMessage fires.
const activeQuestions = computed(() => {
  const id = props.chatId
  if (!id) return []
  return store.activeQuestions[id] || []
})

const questionSubmission = computed(() => {
  const id = props.chatId
  const submission = id ? store.questionSubmissions[id] : undefined
  const requestId = activeQuestions.value[0]?.requestId
  return submission && requestId === submission.requestId ? submission : undefined
})
const questionSubmitting = computed(() => questionSubmission.value?.pending === true)
const dictatingAnswer = ref(false)
const questionError = computed(() => questionSubmission.value?.error || '')

function questionAnswerMap(limit = activeQuestions.value.length): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (let i = 0; i < Math.min(limit, activeQuestions.value.length); i++) {
    const q = activeQuestions.value[i]
    // Conditions are ordered: only answers from fields that are still active
    // may control later fields. Keeping an old answer from a now-hidden field
    // would leave chained dependent questions visible and submit stale data.
    if (!questionIsActive(q, out, activeQuestions.value)) continue
    const answer = questionAnswers.value[i]
    const values = answer ? [...answer.selected] : []
    if (answer?.other?.trim()) values.push(answer.other.trim())
    if (values.length) out[q.id] = values
  }
  return out
}

function isQuestionActive(index: number, question: ActiveQuestion): boolean {
  return questionIsActive(question, questionAnswerMap(index), activeQuestions.value)
}

// The card is only on screen when it wins the dock, or when the dock strip is
// expanded behind a permission. Named because the keyboard shortcuts below key
// off the same condition as the template: a hidden card must not eat digits.
const questionCardVisible = computed(() =>
  activeQuestions.value.length > 0 && (dockPrimary.value === 'question' || dockExpanded.value),
)
// Once nothing is left to fold, the next pile-up starts folded again.
watch(() => dockPrimary.value ? dockStripVisible.value : queueFolds.value, (visible) => {
  if (!visible) dockExpanded.value = false
})

type QuestionAnswer = { selected: Set<string>; other: string }
const questionAnswers = ref<Record<number, QuestionAnswer>>({})
const questionTouched = ref<Record<number, boolean>>({})

// Reset per-question selections whenever the active chat changes or the
// model fires a fresh AskUserQuestion. Watching the array reference catches
// both "new chat" and "new questions in same chat" without us touching the
// answers or validation state by hand.
watch(activeQuestions, () => {
  questionAnswers.value = {}
  questionTouched.value = {}
})

function markQuestionTouched(i: number) {
  if (!questionTouched.value[i]) questionTouched.value = { ...questionTouched.value, [i]: true }
}

function questionValidationMessage(question: ActiveQuestion, index: number): string | null {
  return questionTouched.value[index]
    ? questionAnswerError(question, questionAnswers.value[index])
    : null
}

function ensureAnswer(i: number): QuestionAnswer {
  let a = questionAnswers.value[i]
  if (!a) {
    a = { selected: new Set<string>(), other: '' }
    questionAnswers.value[i] = a
  }
  return a
}

function toggleQuestionOption(i: number, label: string, multi: boolean) {
  const a = ensureAnswer(i)
  if (multi) {
    if (a.selected.has(label)) a.selected.delete(label)
    else a.selected.add(label)
  } else {
    a.selected.clear()
    a.selected.add(label)
    // A scalar V2 field cannot submit both a predefined option and Other.
    a.other = ''
  }
  // Force reactivity since Set mutations aren't tracked.
  questionAnswers.value = { ...questionAnswers.value, [i]: { ...a } }
}

function setQuestionOther(i: number, value: string) {
  const a = ensureAnswer(i)
  a.other = value
  const question = activeQuestions.value[i]
  if (question && !question.multiSelect) a.selected.clear()
  questionAnswers.value = { ...questionAnswers.value, [i]: { ...a } }
}

function questionInputType(q: ActiveQuestion): string {
  if (q.isSecret) return 'password'
  if (q.type === 'number' || q.type === 'integer') return 'number'
  if (q.format === 'email') return 'email'
  if (q.format === 'uri') return 'url'
  if (q.format === 'date') return 'date'
  if (q.format === 'date-time') return 'datetime-local'
  return 'text'
}

function isQuestionOptionSelected(i: number, label: string): boolean {
  return questionAnswers.value[i]?.selected.has(label) ?? false
}

// Digit shortcuts cover the first question only -- the picker almost always
// carries one, and a second block would need a second digit row with no way to
// tell them apart. The badge is rendered from the same function so the hint can
// never claim a key that does nothing.
const MAX_QUESTION_SHORTCUTS = 9

function questionOptionShortcut(qi: number, oi: number): string {
  if (qi !== 0 || oi >= MAX_QUESTION_SHORTCUTS) return ''
  return String(oi + 1)
}

// 1 and 2 approve/deny the first pending permission card, matching the
// question-picker digits. Keys are shown on the buttons so the hint can never
// claim a key that does nothing; the badge is drawn from the same function.
function permissionShortcut(action: 'approve' | 'deny', index: number): string {
  if (index || !pendingApprovals.value.length) return ''
  if (questionCardVisible.value && activeQuestions.value[0].options[action === 'approve' ? 1 : 0]) return ''
  return action === 'approve' ? '2' : '1'
}

// Digit handling for the pending permission card. ChatLayout offers digits to
// the question card first (handleQuestionShortcut), so when a permission and a
// question are both up, the question wins the keys; otherwise the permission
// card gets 1 (deny) / 2 (approve) on the first card. Returning true means
// "eaten" and the layout preventDefaults.
function handlePermissionShortcut(e: KeyboardEvent): boolean {
  if (!pendingApprovals.value.length) return false
  const first = pendingApprovals.value[0]
  if (e.key === '1') {
    store.respondPermission(
      chat.value.chat_id,
      first.request_id,
      false,
      'User denied',
      first.session_id || '',
    )
    return true
  }
  if (e.key === '2') {
    store.respondPermission(
      chat.value.chat_id,
      first.request_id,
      true,
      '',
      first.session_id || '',
    )
    return true
  }
  return false
}

// Keyboard handling for the open question card. ChatLayout owns the single
// window keydown listener (onUnreservedKeydown) and offers the key here first,
// the same way it offers arrows to the home grid; returning true means "eaten",
// and the layout then preventDefaults instead of running its own binding. That
// is what lets an open card outrank the 1-9 workspace switcher without either
// side growing a second listener.
//
// The caller has already screened out modifiers and text fields (composer and
// the card's own "Other" input both count as typing targets), so this only
// decides whether the card has a use for the key.
function handleQuestionShortcut(e: KeyboardEvent): boolean {
  if (!questionCardVisible.value) return false
  const q = activeQuestions.value[0]
  if (!q) return false

  if (e.key === 'Enter') {
    // Never steal Enter from a focused control: on Cancel/Send answer, or on
    // an option button reached by Tab, the native activation is what the user
    // is asking for. Enter only submits from "nowhere in particular", which is
    // where focus sits after picking with a digit.
    if (e.target instanceof HTMLElement && e.target.closest('button, a, [role="button"]')) return false
    // Multi-select is a collection, not a choice: digits toggle and the
    // explicit Send answer ends it, so Enter stays a no-op there.
    if (activeQuestions.value.some(other => other.multiSelect)) return false
    if (!allQuestionsAnswered.value) return false
    submitQuestionAnswers()
    return true
  }

  if (!/^[1-9]$/.test(e.key)) return false
  const opt = q.options[Number(e.key) - 1]
  if (!opt) return false
  toggleQuestionOption(0, opt.value ?? opt.label, q.multiSelect)
  return true
}

// Block Send answer until every active field is present and satisfies the
// provider's V2 constraints. Optional fields may remain empty; non-empty
// values still need to be valid before the request leaves the browser.
const allQuestionsAnswered = computed(() => {
  const qs = activeQuestions.value
  if (!qs.length) return false
  const answers = questionAnswerMap()
  return qs.every((q, index) => (
    !questionIsActive(q, answers, qs)
      || questionAnswerIsValid(q, questionAnswers.value[index])
  ))
})

// The reply sent to the agent keeps the English fallback; the card passes its own.
// Prefer the model's header/question; fall back to "Question N" so an empty
// AskUserQuestion payload never renders as broken markdown (`****: …`) or a
// blank prompt above the option list.
function questionPromptLabel(
  q: { header?: string; question?: string },
  index: number,
  fallback = 'Question {n}',
): string {
  return (q.question || q.header || fallback.replace('{n}', String(index + 1))).trim()
}

function submitQuestionAnswers() {
  if (dictatingAnswer.value || questionSubmitting.value || !allQuestionsAnswered.value) return
  if (!chat.value || chat.value.archived) return
  const qs = activeQuestions.value
  if (!qs.length) return
  const lines: string[] = []
  const nativeAnswers: Record<string, string[]> = {}
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]
    if (!isQuestionActive(i, q)) continue
    const a = questionAnswers.value[i]
    const picked = a ? Array.from(a.selected) : []
    const other = (a?.other || '').trim()
    const parts: string[] = []
    if (picked.length) parts.push(...picked)
    if (other) parts.push(other)
    if (parts.length) nativeAnswers[q.id] = parts
    const answer = parts.length ? parts.join(', ') : '(no answer)'
    lines.push(`**${questionPromptLabel(q, i)}**: ${answer}`)
  }
  const requestId = qs[0]?.requestId || ''
  const sessionId = qs[0]?.sessionId || ''
  if (requestId) {
    if (sessionId) {
      store.respondQuestion(
        chat.value.chat_id,
        requestId,
        nativeAnswers,
        'reply',
        sessionId,
      )
    } else {
      store.respondQuestion(chat.value.chat_id, requestId, nativeAnswers, 'reply')
    }
    return
  }
  const text = lines.join('\n')
  // sendMessage clears activeQuestions for this chat automatically.
  store.sendMessage(chat.value.chat_id, text)
}

function dismissQuestions() {
  if (questionSubmitting.value) return
  const id = props.chatId
  if (!id) return
  const requestId = activeQuestions.value[0]?.requestId || ''
  const sessionId = activeQuestions.value[0]?.sessionId || ''
  if (requestId) {
    if (sessionId) store.respondQuestion(id, requestId, {}, 'cancel', sessionId)
    else store.respondQuestion(id, requestId, {}, 'cancel')
  } else {
    // Claude picker has no round-trip; remember it as resolved so a stale
    // server snapshot can't rebuild it after dismissal.
    store.markResolvedQuestion(id)
    delete store.activeQuestions[id]
    questionAnswers.value = {}
  }
}

// Image-capability question. The server paused before dispatch because the
// selected model can't see images; the card offers same-backend vision
// candidates, an "Open picker" escape hatch, and a Cancel. The countdown
// mirrors the server's 30s wait_for; when it hits zero the buttons disable
// and the server closes the turn with a system bubble.
const activeCapabilityQuestions = computed(() => {
  const id = props.chatId
  if (!id) return []
  return store.activeCapabilityQuestions[id] || []
})

const capabilityNow = ref(Date.now())
let capabilityTimer: number | undefined
watch(activeCapabilityQuestions, (qs) => {
  capabilityNow.value = Date.now()
  if (qs.length && capabilityTimer === undefined) {
    capabilityTimer = window.setInterval(() => { capabilityNow.value = Date.now() }, 1000)
  } else if (!qs.length && capabilityTimer !== undefined) {
    window.clearInterval(capabilityTimer)
    capabilityTimer = undefined
  }
}, { immediate: true })
onBeforeUnmount(() => {
  if (capabilityTimer !== undefined) window.clearInterval(capabilityTimer)
})

function capabilityRemaining(q: { opened_at: number; timeout_s: number }): number {
  const elapsed = Math.floor((capabilityNow.value - q.opened_at) / 1000)
  return Math.max(0, q.timeout_s - elapsed)
}

function capabilityExpired(q: { opened_at: number; timeout_s: number }): boolean {
  return capabilityRemaining(q) <= 0
}

function switchCapabilityModel(q: { request_id: string }, modelId: string) {
  if (!chat.value) return
  store.respondCapability(chat.value.chat_id, q.request_id, 'switch', modelId)
}

function handleCapabilityPickerSelect(q: { request_id: string }, val: string | string[]) {
  const modelId = Array.isArray(val) ? val[0] : val
  if (!modelId) return
  switchCapabilityModel(q, modelId)
}

function capabilitySectionsFor(q: { current_model: string; candidates: Array<{ id: string; label: string; disabled?: boolean; supports_vision?: boolean }> }): import('../lib/modelSections').ModelSection[] {
  const current = q.current_model
  const visionCandidates = q.candidates.filter(c => c.supports_vision && !c.disabled)
  const bucket = activeBucket.value
  const labelMap: Record<string, string> = {}
  for (const c of visionCandidates) labelMap[c.id] = c.label
  const sections: import('../lib/modelSections').ModelSection[] = []
  if (current) {
    sections.push({ key: 'current', label: t('Current model — can’t see images'), models: [current], disabled: true })
  }
  if (visionCandidates.length) {
    const bucketSection = chatModelSections.value.find(s => s.key === capabilitySectionForBucket(bucket))
    const label = bucketSection?.label || bucket
    sections.push({
      key: capabilitySectionForBucket(bucket),
      label,
      models: visionCandidates.map(c => c.id),
      modelLabels: labelMap,
    })
  }
  return sections
}

function cancelCapability(q: { request_id: string }) {
  if (!chat.value) return
  store.respondCapability(chat.value.chat_id, q.request_id, 'cancel')
}

// Section key (ModelSelector) for a bucket, used to preselect the backend when
// the capability card opens the full picker.
function capabilitySectionForBucket(bucket: BucketKey): string {
  return sectionKeyForProvider(bucket)
}

const capabilityPickerSection = ref('')

const activeProvider = computed<ProviderKey>(() => {
  return (chat.value?.provider as ProviderKey) || 'claude'
})

const activeBucket = computed<BucketKey>(() => {
  return (chat.value?.provider as BucketKey) || 'claude'
})

// One section per provider, headed by the CLI's short name ("Claude Code").
// When the CLI's own `default` is listed as the concrete row it runs, a chat
// pinned to another model keeps a way back to it: a last row in its
// provider's group, "Use Claude Code's pick (Opus 4.5)".
const chatModelSections = computed(() => {
  const response = modelsResponse.value
  const provider = activeBucket.value
  const key = sectionKeyForProvider(provider)
  const followsPick = (activeModelId.value || '') === AGENT_DEFAULT_MODEL
  return sectionsFromModelsResponse(response).map(section => {
    if (section.key !== key || followsPick || !section.modelAliases?.[AGENT_DEFAULT_MODEL]) return section
    return {
      ...section,
      models: [...section.models, AGENT_DEFAULT_MODEL],
      modelLabels: { ...section.modelLabels, [AGENT_DEFAULT_MODEL]: t('Use {model}').replace('{model}', () => agentPickLabel(response, provider)) },
    }
  })
})
const pickerModelSections = computed(() => chatModelSections.value.map(section => ({
  ...section,
  disabled: section.disabled || (pickerMode.value === 'normal' && modeWritePending.value),
})))

// The model id the chat is running on, as stored. A tier alias stays an alias
// here: the provider resolves it per turn against its own catalog, so there is
// no single concrete id to substitute.
const activeModelId = computed(() => {
  const stored = chat.value?.model?.trim()
  if (stored) return stored
  // Older OpenCode chats were created before the provider catalog was
  // persisted, so they can legitimately have an empty model. Keep the
  // header actionable by showing the provider's current default while the
  // user can still pick a concrete entry from the popover.
  const provider = chat.value?.provider || ''
  return providerDefaults.value[provider]
    || modelsResponse.value?.provider_models?.[provider]?.[0]
    || (provider === 'claude' ? modelsResponse.value?.default : '')
    || ''
})

const activeModelHighlights = computed(() => {
  const c = chat.value
  if (!c) return []
  const model = activeModelId.value
  if (!model) return []
  // Claude Code's `default` is highlighted as the concrete row it stands for.
  return [displayedModel(modelsResponse.value, activeBucket.value, model)]
})

const bucketLocked = computed(() => {
  const c = chat.value
  if (!c) return false
  // The SDK assigns ``session_id`` on the first turn, so any non-empty
  // value means the chat has history and the bucket is fixed. The
  // server enforces the same rule on PATCH; this just hides the choice
  // so the user doesn't try and get a 400 back.
  return Boolean(c.session_id) || view.activeMessages.length > 0
})

// Thinking levels are provider-native and may be narrowed per model when the
// catalog reports levels. The chips are the current model's set, in a
// recovery too: the pick applies the model and retries in one go, so the
// chips cannot follow a model the user has not chosen yet. A recovery's
// staged level is validated against the picked model in selectModel, which
// drops it when that model does not offer it.
const filteredThinkingLevels = computed(() => {
  const model = chat.value?.model || ''
  const modelLevels = modelsResponse.value?.model_reasoning_levels?.[model]
  const levels = modelLevels?.length
    ? modelLevels
    : thinkingLevels.value[activeProvider.value] || []
  return levels
})

// The same levels for the narrow footer's menu button: '' is Auto.
const thinkingMenuOptions = computed(() => ['', ...filteredThinkingLevels.value].map(level => ({
  value: level,
  label: level ? t(level.charAt(0).toUpperCase() + level.slice(1)) : t('Auto'),
})))

const showThinkingLevels = computed(() => {
  if (!filteredThinkingLevels.value.length) return false
  return true
})

// Thinking level for the header chip. An empty thinking_level means the user
// left it at the provider default ("auto"), which the chip does not report —
// only an explicitly chosen level gets a segment. "think:" keeps this segment
// apart from the mode segment, whose default value is also "auto".
const chipThinkingLabel = computed(() => {
  const level = (chat.value?.thinking_level || '').trim().toLowerCase()
  // "auto" is the provider default, not a user-selected tuning knob. It is
  // still available inside the picker, but repeating it in the compact header
  // chip made the default look like an explicit mode.
  return level && level !== 'auto' ? `think:${level}` : ''
})

// The provider is already the chip's first segment, so a model id that
// repeats it as a prefix ("opencode/deepseek-...") wastes the width budget.
// The tooltip keeps the full id.
// The chip reads "<provider> · <model>": the provider is the CLI's short name
// and the model its readable name, the agent's own "default" entry named by
// the model it runs. While the catalog is loading (or the agent has not said
// which model its default is) the chip shows the provider alone.
const chipProviderLabel = computed(() => providerShortLabel(modelsResponse.value, activeBucket.value))
const chipModelLabel = computed(() => modelName(modelsResponse.value, activeBucket.value, activeModelId.value || ''))

const inputPlaceholder = computed(() => {
  const comments = view.pendingChatComments.length + view.pendingComments.length
  if (comments) return comments === 1
    ? t('Reply — 1 comment will be sent with it')
    : t('Reply — {n} comments will be sent with it').replace('{n}', String(comments))
  if (view.isStreaming) return t('Reply and queue')
  return t('Reply to Ciaobot')
})
const keyboard = useKeyboardSettings()
const touchKeyboard = () => typeof window !== 'undefined'
  && typeof window.matchMedia === 'function'
  && window.matchMedia('(pointer: coarse)').matches
const enterSends = () => !voice.inline && keyboard.settings.value.keyboard_send_mode === 'enter' && !touchKeyboard()
const sendChordLabel = computed(() => enterSends() ? '↩' : (isApplePlatform() ? '⌘↩' : 'Ctrl+↩'))


// ── Chat comment selection UX ─────────────────────────────────────────
type ChatCommentDraft = ChatCommentAnchor & {
  selection: string
  text: string
}
const selectionAnchor = ref<{ top: number; left: number; dock?: { top: number; left: number } } | null>(null)
const { draftAnchor, followSelection } = useCommentDraftAnchor()

const COMMENT_PILL_H = 44
const commentDraft = ref<ChatCommentDraft | null>(null)
const editingChatCommentId = ref<string | null>(null)
const editingChatCommentText = ref('')
const chipEditAnchor = ref<{ top: number; left: number } | null>(null)
const commentDraftImages = ref<string[]>([])
const commentDraftImageNames = ref<string[]>([])
const editingChatCommentImages = ref<string[]>([])
const editingChatCommentImageNames = ref<string[]>([])
const composeText = computed({
  get: () => commentDraft.value?.text ?? '',
  set: (v: string) => {
    if (commentDraft.value) commentDraft.value.text = v
  },
})
let lastChatSelectionText = ''
let lastChatSelectionRange: Range | null = null
let lastChatSelectionBubble: HTMLElement | null = null
let lastChatSelectionMsgId: string | undefined
let lastChatSelectionMsgIndex: number | undefined
let lastChatSelectionMsgRole: string | undefined
let lastChatSelectionOccurrenceIndex: number | undefined
let lastChatSelectionParagraphIndex: number | undefined
let draftBubbleEl: HTMLElement | null = null
const commentBubbleById = new Map<string, HTMLElement>()
const DRAFT_COMMENT_ID = '__draft__'

function truncate(s: string, n: number): string {
  if (!s) return ''
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

function getSelectionStartOffsetInElement(container: HTMLElement, range: Range): number {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  let charPos = 0
  let node: Node | null
  while ((node = walker.nextNode())) {
    if (node === range.startContainer) {
      return charPos + range.startOffset
    }
    charPos += node.textContent?.length || 0
  }
  return -1
}

function computeOccurrenceIndex(contentEl: HTMLElement, range: Range, selection: string): number {
  const fullText = contentEl.textContent || ''
  const startOffset = getSelectionStartOffsetInElement(contentEl, range)
  if (startOffset === -1) return 0
  return commentTextOccurrenceIndex(fullText, selection, startOffset)
}

function computeParagraphIndex(contentEl: HTMLElement, range: Range): number {
  const blocks = contentEl.querySelectorAll('p, li, pre, blockquote, h1, h2, h3, h4, h5, h6')
  if (blocks.length > 0) {
    const idx = Array.from(blocks).findIndex(b => b.contains(range.startContainer))
    if (idx !== -1) return idx
  }
  const startOffset = getSelectionStartOffsetInElement(contentEl, range)
  if (startOffset > 0) {
    const textBefore = (contentEl.textContent || '').slice(0, startOffset)
    const doubleNewlines = textBefore.match(/\n\s*\n/g)
    return doubleNewlines ? doubleNewlines.length : 0
  }
  return 0
}

function updateChatSelectionAnchorFromRange(range: Range): void {
  const msgs = messagesEl.value
  if (!msgs) {
    selectionAnchor.value = null
    return
  }

  const rects = range.getClientRects()
  const endRect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect()
  const msgsRect = msgs.getBoundingClientRect()
  const visible = endRect.bottom > msgsRect.top
    && endRect.top < msgsRect.bottom
    && endRect.right > msgsRect.left
    && endRect.left < msgsRect.right
  if (!visible) {
    selectionAnchor.value = null
    return
  }

  const popoverW = Math.min(420, window.innerWidth * 0.9)
  selectionAnchor.value = {
    top: clampAnchorTop(endRect.bottom + 2, COMMENT_PILL_H),
    left: clampAnchorLeft(endRect.right + 6, popoverW),
    dock: commentTriggerDock(endRect, msgsRect),
  }
}

const isProgrammaticScrolling = ref(false)
let programmaticScrollTimer: ReturnType<typeof setTimeout> | null = null

function onChatScrollReanchor(): void {
  if (isProgrammaticScrolling.value) return
  closeChatCommentPopover()
  if (commentDraft.value || !lastChatSelectionRange) return
  try {
    if (!lastChatSelectionRange.startContainer.isConnected) {
      lastChatSelectionRange = null
      selectionAnchor.value = null
      return
    }
    updateChatSelectionAnchorFromRange(lastChatSelectionRange)
  } catch {
    lastChatSelectionRange = null
    selectionAnchor.value = null
  }
}

function clipSelectionToContent(range: Range, contentEl: HTMLElement): Range | null {
  if (!range.intersectsNode(contentEl)) return null
  const bounds = document.createRange()
  bounds.selectNodeContents(contentEl)
  const clipped = range.cloneRange()
  if (clipped.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) {
    clipped.setStart(bounds.startContainer, bounds.startOffset)
  }
  if (clipped.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) {
    clipped.setEnd(bounds.endContainer, bounds.endOffset)
  }
  return clipped
}

function onChatSelectionChange(): void {
  if (commentDraft.value) return
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    lastChatSelectionRange = null
    selectionAnchor.value = null
    return
  }
  const range = sel.getRangeAt(0)
  // Only react to selections inside message bubbles
  const msgs = messagesEl.value
  if (!msgs || !msgs.contains(range.startContainer) || !msgs.contains(range.endContainer)) {
    lastChatSelectionRange = null
    selectionAnchor.value = null
    return
  }
  // Skip if the selection is inside an input/textarea
  const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  const endEl = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement
  if (startEl?.closest('textarea, input') || endEl?.closest('textarea, input')) {
    lastChatSelectionRange = null
    selectionAnchor.value = null
    return
  }
  // Find the bubble this selection lives in. Required so applyHighlights()
  // only wraps the matching text in the originating bubble, not every bubble
  // that happens to contain the same string.
  const bubble = startEl?.closest('.message') as HTMLElement | null
  if (!bubble) {
    lastChatSelectionRange = null
    selectionAnchor.value = null
    return
  }
  const contentEl = (bubble.querySelector('.message-content') || bubble) as HTMLElement
  // A drag that crosses the reply's footer (Outputs, action buttons, meta) is
  // still a quote of the reply text only, not its controls.
  const clipped = clipSelectionToContent(range, contentEl)
  if (!clipped) {
    lastChatSelectionRange = null
    selectionAnchor.value = null
    return
  }
  const text = cleanCommentSelection(clipped.toString().trim())
  if (!text) {
    lastChatSelectionRange = null
    selectionAnchor.value = null
    return
  }
  lastChatSelectionText = text
  lastChatSelectionBubble = bubble
  lastChatSelectionRange = clipped

  lastChatSelectionMsgId = bubble.dataset.msgId
  lastChatSelectionMsgIndex = bubble.dataset.msgIndex ? parseInt(bubble.dataset.msgIndex, 10) : undefined
  lastChatSelectionMsgRole = bubble.dataset.msgRole
  lastChatSelectionOccurrenceIndex = computeOccurrenceIndex(contentEl, clipped, text)
  lastChatSelectionParagraphIndex = computeParagraphIndex(contentEl, clipped)

  updateChatSelectionAnchorFromRange(clipped)
}

function openCommentForSelection(initialText = ''): void {
  if (!selectionAnchor.value || !lastChatSelectionText) return
  closeChatCommentPopover()
  followSelection({ top: selectionAnchor.value.top, left: selectionAnchor.value.left }, lastChatSelectionRange, lastChatSelectionBubble)
  draftBubbleEl = lastChatSelectionBubble
  commentDraftImages.value = []
  commentDraftImageNames.value = []
  commentDraft.value = {
    selection: lastChatSelectionText,
    text: initialText,
    messageId: lastChatSelectionMsgId,
    messageIndex: lastChatSelectionMsgIndex,
    messageRole: lastChatSelectionMsgRole,
    occurrenceIndex: lastChatSelectionOccurrenceIndex,
    paragraphIndex: lastChatSelectionParagraphIndex,
  }
  selectionAnchor.value = null
  lastChatSelectionRange = null
  window.getSelection()?.removeAllRanges()
  nextTick(() => applyHighlights())
}

function cancelChatComment(): void {
  commentDraft.value = null
  draftAnchor.value = null
  commentDraftImages.value = []
  commentDraftImageNames.value = []
  draftBubbleEl = null
  lastChatSelectionText = ''
  lastChatSelectionBubble = null
  lastChatSelectionRange = null
  lastChatSelectionMsgId = undefined
  lastChatSelectionMsgIndex = undefined
  lastChatSelectionMsgRole = undefined
  lastChatSelectionOccurrenceIndex = undefined
  lastChatSelectionParagraphIndex = undefined
  nextTick(() => applyHighlights())
}

function saveChatComment(): void {
  const draft = commentDraft.value
  if (!draft) return
  const note = draft.text.trim()
  if (!note) return
  const id = store.addPendingChatComment(props.chatId, {
    selection: draft.selection,
    comment: note,
    images: commentDraftImages.value.length ? commentDraftImages.value : undefined,
    imageNames: commentDraftImageNames.value,
    messageId: draft.messageId,
    messageIndex: draft.messageIndex,
    messageRole: draft.messageRole,
    occurrenceIndex: draft.occurrenceIndex,
    paragraphIndex: draft.paragraphIndex,
  })
  if (draftBubbleEl) commentBubbleById.set(id, draftBubbleEl)
  draftBubbleEl = null
  commentDraft.value = null
  draftAnchor.value = null
  commentDraftImages.value = []
  commentDraftImageNames.value = []
  lastChatSelectionText = ''
  lastChatSelectionBubble = null
  lastChatSelectionRange = null
  lastChatSelectionMsgId = undefined
  lastChatSelectionMsgIndex = undefined
  lastChatSelectionMsgRole = undefined
  lastChatSelectionOccurrenceIndex = undefined
  lastChatSelectionParagraphIndex = undefined
  nextTick(() => applyHighlights())
}

// Selecting transcript text and typing (or pasting) opens the
// composer directly, so the "Comment" pill is a hint rather than a required
// click.
useTypeToComment({
  draft: () => commentDraft.value,
  popover: () => commentComposeDraftRef.value,
  isActive: () => !!selectionAnchor.value && !commentDraft.value && !editingChatCommentId.value,
  open: (initialText: string) => openCommentForSelection(initialText),
})

// ── Edit / remove pending chat comments from the sidebar ─────────────
function startEditChatComment(c: { id: string; selection: string; comment: string; images?: string[]; imageNames?: string[] }): void {
  editingChatCommentId.value = c.id
  editingChatCommentText.value = c.comment
  editingChatCommentImages.value = c.images ? [...c.images] : []
  editingChatCommentImageNames.value = editingChatCommentImages.value.map((_, i) => c.imageNames?.[i] ?? '')
}
function cancelEditChatComment(): void {
  editingChatCommentId.value = null
  editingChatCommentText.value = ''
  editingChatCommentImages.value = []
  editingChatCommentImageNames.value = []
  chipEditAnchor.value = null
}
function saveEditChatComment(id: string): void {
  const text = editingChatCommentText.value.trim()
  if (!text) return
  store.updatePendingChatComment(id, text, editingChatCommentImages.value, editingChatCommentImageNames.value)
  cancelEditChatComment()
}

function deleteChatComment(id: string): void {
  if (commentPopover.value?.openId === id) closeChatCommentPopover()
  store.removePendingChatComment(id)
  commentBubbleById.delete(id)
  if (editingChatCommentId.value === id) cancelEditChatComment()
  nextTick(() => applyHighlights())
}

// ── Highlight wrap / clear in message bubbles ────────────────────────
function clearHighlights(root: HTMLElement): void {
  const existing = root.querySelectorAll('.comment-highlight')
  for (const el of Array.from(existing)) {
    const parent = el.parentNode
    if (!parent) continue
    parent.replaceChild(document.createTextNode(el.textContent || ''), el)
    parent.normalize()
  }
}

function findBubbleForComment(root: HTMLElement, c: { id: string; selection: string; messageId?: string; messageIndex?: number; messageRole?: string }): HTMLElement | null {
  const stored = commentBubbleById.get(c.id)
  if (stored && root.contains(stored)) {
    const content = stored.querySelector('.message-content')
    const text = content?.textContent || ''
    if (commentTextMatches(text, c.selection)) {
      return stored
    }
  }

  if (c.messageId) {
    const escapedId = escapeCssAttrValue(c.messageId)
    const byId = root.querySelector(`.message[data-msg-id="${escapedId}"]`) as HTMLElement | null
    if (byId) return byId
  }

  if (c.messageIndex != null && c.messageIndex >= 0) {
    const byIndex = root.querySelector(`.message[data-msg-index="${c.messageIndex}"]`) as HTMLElement | null
    if (byIndex) return byIndex
  }

  const bubbles = root.querySelectorAll('.message')
  for (const bubble of Array.from(bubbles)) {
    const el = bubble as HTMLElement
    if (c.messageRole && el.dataset.msgRole && el.dataset.msgRole !== c.messageRole) {
      continue
    }
    const content = el.querySelector('.message-content')
    if (!content) continue
    const text = content.textContent || ''
    if (commentTextMatches(text, c.selection)) {
      return el
    }
  }
  return null
}

function applyHighlights(): void {
  const root = messagesEl.value
  if (!root) return
  clearHighlights(root)

  for (const c of view.pendingChatComments) {
    const bubble = findBubbleForComment(root, c)
    if (bubble) {
      highlightCommentText(bubble, c.selection, c.id, c.occurrenceIndex)
    } else {
      console.warn('Bubble not found for comment', c.id, c.selection.slice(0, 80))
    }
  }

  // Also highlight the in-progress draft selection so the user sees what
  // they're commenting on while they type, not only after saving.
  const draft = commentDraft.value
  if (draft && draftBubbleEl && root.contains(draftBubbleEl)) {
    highlightCommentText(draftBubbleEl, draft.selection, DRAFT_COMMENT_ID, draft.occurrenceIndex)
  }
}

// ── Click / hover sync between highlights, read popover, and sidebar ──
// The popover state lives in the child so hover never touches this component's
// render (the transcript is rendered inline here and is not virtualized). The
// handlers are read off the ref at event time, not at render time.
const commentPopover = ref<InstanceType<typeof ChatCommentPopover> | null>(null)

function onChatHighlightHover(e: MouseEvent): void {
  commentPopover.value?.onTargetOver(e)
}

function onChatHighlightHoverOut(e: MouseEvent): void {
  commentPopover.value?.onTargetOut(e)
}

function closeChatCommentPopover(): void {
  commentPopover.value?.close()
}

function handleHighlightClick(e: MouseEvent): void {
  const id = commentPopover.value?.pinFromEvent(e)
  if (!id) return
  e.stopPropagation()
}

// iOS Safari mishandles scrollIntoView on nested scrollable containers
// (it can scroll the wrong ancestor). Compute offsetTop relative to the
// scroll container and set scrollTop directly instead.
function offsetTopWithin(el: HTMLElement, root: HTMLElement): number {
  let top = 0
  let node: HTMLElement | null = el
  while (node && node !== root) {
    top += node.offsetTop
    node = node.offsetParent as HTMLElement | null
  }
  return top
}

function scrollToHighlight(id: string): void {
  const root = messagesEl.value
  if (!root) return
  const hl = root.querySelector(`.comment-highlight[data-comment-id="${id}"]`) as HTMLElement | null
  if (!hl) return
  const top = Math.max(0, offsetTopWithin(hl, root) - (root.clientHeight - hl.offsetHeight) / 2)
  // A deliberate move up: stop following the bottom so the highlight stays put.
  if (root.scrollHeight - top - root.clientHeight > 4) isNearBottom.value = false
  root.scrollTo({ top, behavior: 'smooth' })
}

// Click from a pending chat-comment chip: scroll the conversation to the
// highlighted text AND flash it briefly so the eye lands on the right span.
function jumpToCommentHighlight(id: string, onComplete?: () => void): void {
  isProgrammaticScrolling.value = true
  scrollToHighlight(id)
  const root = messagesEl.value
  if (!root) return
  const hl = root.querySelector(`.comment-highlight[data-comment-id="${id}"]`) as HTMLElement | null
  if (!hl) return
  hl.classList.remove('comment-highlight--pulse')
  // force reflow so re-adding the class restarts the animation
  void hl.offsetWidth
  hl.classList.add('comment-highlight--pulse')
  setTimeout(() => hl.classList.remove('comment-highlight--pulse'), 1200)

  if (programmaticScrollTimer) clearTimeout(programmaticScrollTimer)
  programmaticScrollTimer = setTimeout(() => {
    isProgrammaticScrolling.value = false
    programmaticScrollTimer = null
    if (onComplete) onComplete()
  }, 350)
}

function anchorFromElement(el: HTMLElement): { top: number; left: number } {
  const rect = el.getBoundingClientRect()
  return {
    top: clampAnchorTop(rect.bottom + 6, 80),
    left: clampAnchorLeft(rect.left, 280),
  }
}

function openEditFromChatPopover(c: { id: string; comment: string; images?: string[] }): void {
  const hl = messagesEl.value?.querySelector(`.comment-highlight[data-comment-id="${c.id}"]`) as HTMLElement | null
  const anchor = hl ? anchorFromElement(hl) : null
  chipEditAnchor.value = anchor
  const target = view.pendingChatComments.find(x => x.id === c.id)
  if (target) startEditChatComment(target)
}

// Clicking a pending comment chip scrolls to the commented text in the transcript,
// pulses the highlight, and pins the read popover over the highlight.
function openChatCommentChip(id: string, _e: MouseEvent): void {
  const c = view.pendingChatComments.find(x => x.id === id)
  if (!c) return
  cancelEditChatComment()

  jumpToCommentHighlight(id, () => {
    const rootEl = messagesEl.value
    if (!rootEl) return
    const hl = rootEl.querySelector(`.comment-highlight[data-comment-id="${id}"]`) as HTMLElement | null
    if (hl) {
      commentPopover.value?.show(id, hl, true)
    }
  })
}

// Sending the turn clears every pending comment, and switching chats swaps the
// bucket. Either way the chip the popover is anchored to is gone, so close it
// instead of leaving an editor floating over a comment that no longer exists.
watch(
  () => view.pendingChatComments.some(c => c.id === editingChatCommentId.value),
  (stillThere) => {
    if (editingChatCommentId.value && !stillThere) cancelEditChatComment()
  }
)

// File comments have no highlight in the transcript, so the chip opens the
// document at the commented line instead.
function openFileCommentChip(c: { id?: string; path: string; lineStart?: number | null }): void {
  if (!c.path) return
  const activePinKey = props.chatId
  const pinnedPath = activePinKey ? store.pinnedFileFor(activePinKey) : ''
  if (pinnedPath && pinnedPath === c.path) {
    window.dispatchEvent(new CustomEvent('ciao:jump-pinned-comment', {
      detail: { id: c.id, line: c.lineStart }
    }))
  } else {
    fileViewer.open(c.path, c.lineStart ?? null, chat.value?.chat_id || '')
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('selectionchange', onChatSelectionChange)
}

// Opening a chat puts the cursor in the composer, so typing just works.
// ChatLayout keys this panel on chat_id, so it remounts per chat and this
// covers switching chats as well as opening one.
//
// Two deliberate exceptions:
//
//   A pending question or permission card. Its options are numbered on screen
//     and 1-9 picks one, but ChatLayout only offers a key to the card when
//     focus is NOT in a text field (see handleQuestionShortcut's contract).
//     Focusing here would turn "press 2" into typing "2", in exactly the chats
//     that are blocked waiting for that answer.
//
//   Narrow viewports. Focus is what raises the on-screen keyboard (see
//     handleInputFocus), so on a phone this would cover half the transcript on
//     every chat you tap into, and iOS zooms the page on focus besides.
const COMPOSER_FOCUS_MIN_WIDTH = 768

// Startup may await slow assets; a newer interaction owns focus from then on.
const startupFocusEvents = ['pointerdown', 'keydown', 'focusin'] as const
let startupFocusCancelled = false
function cancelStartupFocus(event?: Event): void {
  if (event && isLandingLandmarkFocus(event)) return
  startupFocusCancelled = true
  for (const event of startupFocusEvents) {
    document.removeEventListener(event, cancelStartupFocus, true)
  }
}

function focusComposerOnOpen(): void {
  if (props.inactive) return
  if (window.innerWidth < COMPOSER_FOCUS_MIN_WIDTH) return
  if (questionCardVisible.value || pendingApprovals.value.length || numberedRequest.value || replyChoices.value.length) return
  focusComposer()
}

/** Put the caret at the end of this pane's composer (ChatLayout's focus-pane shortcuts). */
function focusComposer(): void {
  const el = inputEl.value
  if (!el) return
  el.focus()
  // A restored draft would otherwise take the caret at offset 0, so the next
  // keystroke would prepend to what the user already wrote.
  el.selectionStart = el.selectionEnd = el.value.length
}

// Only the pane with the keyboard imports a native desktop drop.
const onNativeDragEnter = () => { if (!props.inactive) handleNativeFileDragEnter() }
const onNativeDrop = (e: Event) => { if (!props.inactive) handleNativeFileDrop(e) }

// Finder owns dragend for external drags. If WebKit misses dragleave too,
// ordinary input resuming signals that the drag has finished. Let a panel
// drop read the hovered zone before the event bubbles to the window.
watch(dragOver, (visible, _, onCleanup) => {
  if (!visible) return
  const events = ['dragend', 'drop', 'blur', 'pointermove', 'pointerdown', 'keydown']
  for (const event of events) window.addEventListener(event, handleNativeFileDragLeave)
  onCleanup(() => {
    for (const event of events) window.removeEventListener(event, handleNativeFileDragLeave)
  })
})

let modelsSeq = 0
const modelsRefreshing = ref(false)
function applyModelsResponse(response: ModelsResponse): void {
  modelsResponse.value = response
  models.value = response.models
  providerModels.value = response.provider_models || {}
  providerDefaults.value = response.provider_defaults || {}
  thinkingLevels.value = response.thinking_levels || {}
}
async function loadModels(authChangeProviders: readonly string[] = [], force = false): Promise<void> {
  const seq = ++modelsSeq
  try {
    const r = await api.get<ModelsResponse>(force ? '/api/models?refresh=1' : '/api/models')
    // Quick reopens can resolve out of order; only the newest request lands.
    if (seq !== modelsSeq) return
    applyModelsResponse(withoutProviderCatalogs(r, taskStore.uncertainModelProviders))
  } catch {
    if (seq !== modelsSeq || !authChangeProviders.length) return
    for (const provider of authChangeProviders) taskStore.markModelCatalogUncertain(provider)
  }
}
async function refreshModels(): Promise<void> {
  if (modelsRefreshing.value) return
  modelsRefreshing.value = true
  try {
    await loadModels([], true)
  } finally {
    modelsRefreshing.value = false
  }
}
watch(
  () => taskStore.uncertainModelProviders.join('\0'),
  (current, previous) => {
    const uncertain = current ? current.split('\0') : []
    const prior = previous ? previous.split('\0') : []
    const added = uncertain.filter(provider => !prior.includes(provider))
    const removed = prior.filter(provider => !uncertain.includes(provider))
    if (added.length) {
      modelsSeq++
      if (modelsResponse.value) {
        applyModelsResponse(withoutProviderCatalogs(modelsResponse.value, added))
      }
    }
    if (removed.length) void loadModels(removed)
  },
  { flush: 'sync' },
)

onMounted(async () => {
  for (const event of startupFocusEvents) {
    document.addEventListener(event, cancelStartupFocus, true)
  }
  window.addEventListener('ciao:native-file-drag-enter', onNativeDragEnter)
  window.addEventListener('ciao:native-file-drag-leave', handleNativeFileDragLeave)
  window.addEventListener('ciao:native-file-drop', onNativeDrop)
  window.addEventListener('pointerup', releaseReaderPointer)
  window.addEventListener('pointercancel', releaseReaderPointer)
  scrollToBottom()
  if (messagesEl.value && messagesContentEl.value && typeof ResizeObserver !== 'undefined') {
    // The scroll viewport can stay the same size while a message above it grows.
    // Observe both boxes and keep following only while the reader is at the end.
    messagesResizeObserver = new ResizeObserver(() => {
      stickToBottomIfNeeded()
      checkScroll()
    })
    messagesResizeObserver.observe(messagesEl.value)
    messagesResizeObserver.observe(messagesContentEl.value)
  }
  await loadModels()
  await initialAgents
  notifyChatFocused(chat.value?.chat_id)
  nextTick(() => {
    autoResize()
    if (!startupFocusCancelled) {
      cancelStartupFocus()
      focusComposerOnOpen()
    }
  })
})

onBeforeUnmount(() => {
  cancelStartupFocus()
  window.removeEventListener('ciao:native-file-drag-enter', onNativeDragEnter)
  window.removeEventListener('ciao:native-file-drag-leave', handleNativeFileDragLeave)
  window.removeEventListener('ciao:native-file-drop', onNativeDrop)
  commentPopover.value?.clearPendingClose()
  if (typeof document !== 'undefined') {
    document.removeEventListener('selectionchange', onChatSelectionChange)
  }
  window.removeEventListener('pointerup', releaseReaderPointer)
  window.removeEventListener('pointercancel', releaseReaderPointer)
  messagesResizeObserver?.disconnect()
  messagesResizeObserver = null
  if (clockTimer) { clearInterval(clockTimer); clockTimer = null }
})

// Tell the service worker which chat is in focus so it can clear the badge
function notifyChatFocused(chatId: string | undefined) {
  // Only the pane with the keyboard is the chat in focus.
  if (!chatId || props.inactive) return
  if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({ type: 'chat-focused', chat_id: chatId })
  }
}

watch(() => chat.value?.chat_id, (id) => notifyChatFocused(id))

const knownFilePaths = computed(() => touchedFiles.value.map(f => f.file_path))
// Use the same managed entries as Files, including older chats without a
// save card. Keep the cache key stable through unrelated transcript updates.
const artifactPathsKey = computed(() => JSON.stringify(railFiles.value.flatMap(row =>
  row.artifactId ? [[row.artifactId, row.file_path]] : [])))
const artifactPaths = computed(() => new Map<string, string>(JSON.parse(artifactPathsKey.value)))

// Bare IDs use picker eligibility. Explicit user mentions can also resolve
// archives through useChatMentions without adding them to picker results.
function reachableChatLinks(): [string, string][] {
  const pairs: [string, string][] = []
  for (const chat of openableChats.value) {
    if (!isChatId(chat.chat_id)) continue
    pairs.push([chat.chat_id, chat.title || ''])
  }
  return pairs
}

// A reference links to the conversation's title, so a renamed conversation
// changes the rendering too. The key is the id/title pairs themselves, sorted
// by id: the number of chats says nothing about whether a title moved.
const knownChatLinksKey = computed(() => JSON.stringify(
  reachableChatLinks().sort((a, b) => a[0].localeCompare(b[0])),
))

// The map the renderers take. It is derived from the key, so it is rebuilt
// only when an id or a title actually changes: a chat-list poll that returns
// the same conversations leaves the transcript alone.
const knownChatLinks = computed(() => {
  const known = new Map<string, string>()
  const pairs = JSON.parse(knownChatLinksKey.value) as [string, string][]
  for (const [id, title] of pairs) known.set(id, title)
  return known
})

// The composer names only chats a sent mention could open from this workspace.
const draftChatTitles = computed(() => new Map(mentionChats.value.map(item => [item.chat_id, item.title])))
const draftMentions = computed(() => inlineMentions.draft(inputText.value, draftChatTitles.value))

const mdCache = new Map<string, string>()
// User bubbles render through a different pipeline (raw HTML is escaped, see
// lib/safeMarkdown.ts), so the two renderings cannot share one text-keyed cache.
const userMdCache = new Map<string, string>()
// The final reply bubble alone takes the confirmed file mentions, so its
// rendering has its own cache, keyed by the identity of the target map.
const assistantMdCache = new Map<string, string>()
let assistantCacheTargets: FileMentionTargets | null = null
let assistantCacheArtifacts: FileMentionTargets | null = null
const MAX_MD_CACHE_SIZE = 500
// Bumped on every cache clear and read by each renderer before its lookup: a
// cache hit reads nothing else reactive, so without it a component that drew
// from the cache (ChatTranscriptTurns, which ChatPanel re-renders no longer
// reach) would keep the stale rendering.
const mdCacheEpoch = ref(0)
// Invalidate once per batch of changes to file links, chat links or the
// chat that owns local links, even when the message text stays the same.
watch([() => knownFilePaths.value.join('|'), knownChatLinksKey, () => props.chatId, inlineMentions.catalog], () => {
  mdCache.clear()
  userMdCache.clear()
  assistantMdCache.clear()
  mdCacheEpoch.value += 1
})

function renderTraceMarkdown(text: string): string {
  return renderSafeMarkdown(text, knownFilePaths.value, knownChatLinks.value, { openLocal: true, chatId: props.chatId })
}

function renderMarkdown(text: string): string {
  if (!text) return ''
  void mdCacheEpoch.value
  const cached = mdCache.get(text)
  if (cached !== undefined) return cached

  const rendered = renderTraceMarkdown(text)
  if (mdCache.size >= MAX_MD_CACHE_SIZE) {
    // Plain FIFO eviction — fine for chat scroll-back.
    const firstKey = mdCache.keys().next().value
    if (firstKey !== undefined) mdCache.delete(firstKey)
  }
  mdCache.set(text, rendered)
  return rendered
}

function renderAssistantMarkdown(text: string): string {
  if (!text) return ''
  void mdCacheEpoch.value
  // Read before the cache lookup so a confirmed target re-renders the text.
  const targets = fileMentions.targets.value
  const artifacts = artifactPaths.value
  if (targets !== assistantCacheTargets || artifacts !== assistantCacheArtifacts) {
    assistantMdCache.clear()
    assistantCacheTargets = targets
    assistantCacheArtifacts = artifacts
  }
  const cached = assistantMdCache.get(text)
  if (cached !== undefined) return cached

  const rendered = inlineMentions.decorate(renderSafeMarkdown(text, knownFilePaths.value, knownChatLinks.value, {
    openLocal: true, chatId: props.chatId, fileMentionTargets: targets, artifactPaths: artifacts,
  }), text)
  if (assistantMdCache.size >= MAX_MD_CACHE_SIZE) {
    const firstKey = assistantMdCache.keys().next().value
    if (firstKey !== undefined) assistantMdCache.delete(firstKey)
  }
  assistantMdCache.set(text, rendered)
  return rendered
}

function userAttachments(content: string) { return splitAttachmentBlock(content || '').attachments }
function userText(content: string) { return splitAttachmentBlock(content || '').text }

// Preserve the literal draft (including line breaks and Markdown). Only the
// same trusted mention controls as the sent bubble may add markup here.
function renderQueuedText(text: string): string {
  return inlineMentions.decorate(queuedMentionHtml(text, knownChatLinks.value), text)
}

function renderUserMessage(text: string): string {
  if (!text) return ''
  void mdCacheEpoch.value
  const cached = userMdCache.get(text)
  if (cached !== undefined) return cached

  const rendered = inlineMentions.decorate(renderSafeUserMarkdown(text, knownFilePaths.value, knownChatLinks.value, {
    openLocal: true, chatMentions: true,
  }), text)
  if (userMdCache.size >= MAX_MD_CACHE_SIZE) {
    const firstKey = userMdCache.keys().next().value
    if (firstKey !== undefined) userMdCache.delete(firstKey)
  }
  userMdCache.set(text, rendered)
  return rendered
}

function renderActivityLine(line: string): string {
  return linkifyText(line, knownFilePaths.value)
}

async function copyMessageText(text: string, key: string): Promise<void> {
  const trimmed = text.trim()
  if (!trimmed) return
  const copied = await writeClipboard(trimmed)
  if (!copied) return
  copiedMessageKey.value = key
  setTimeout(() => {
    if (copiedMessageKey.value === key) copiedMessageKey.value = null
  }, 1500)
}

async function forkConversation(message: ChatMessage, key: string): Promise<void> {
  const sourceChatId = props.chatId
  if (!sourceChatId || forkLoadingKey.value) return
  const snapshot = buildForkSnapshot(view.activeMessages, message)
  if (!snapshot) {
    errorToast(
      store,
      t => [t('Could not fork conversation'), t('This answer is no longer available as a fork point.')],
      { source: { chatId: sourceChatId } },
    )
    return
  }
  forkLoadingKey.value = key
  try {
    await store.forkChat(sourceChatId, snapshot.messages, snapshot.turnIndex)
    await nextTick()
    inputEl.value?.focus()
  } catch (error) {
    store.pushErrorToast(
      t('Could not fork conversation'),
      error instanceof Error ? error.message : String(error),
      { source: { chatId: sourceChatId } },
    )
  } finally {
    forkLoadingKey.value = null
  }
}

// Subagent activity lines are tagged with the leading turnstile arrow by the
// store's tool_use handler when an event arrives with parent_tool_use_id set.
// Used to indent and de-emphasize them so the trace reads "parent → subagent
// → parent" without the user mistaking subagent work for the parent's own.
function handleFileLinkClick(e: MouseEvent): void {
  const target = e.target as HTMLElement | null
  if (!target) return
  const src = target.closest<HTMLAnchorElement>('a.chat-image-link')?.dataset.imageSrc
  if (src && isChatImageSource(src)) {
    e.preventDefault()
    e.stopPropagation()
    openMessageImage(src.replace(/^\/api\/images\//, ''))
    return
  }
  const a = target.closest('a.file-link') as HTMLAnchorElement | null
  if (!a) return
  e.preventDefault()
  e.stopPropagation()
  const path = a.getAttribute('data-file-path') || ''
  const lineAttr = a.getAttribute('data-line')
  const line = lineAttr ? parseInt(lineAttr, 10) : null
  const cid = chat.value?.chat_id || ''
  void fileViewer.openLink(path, Number.isFinite(line as number) ? line : null, cid)
}

// One delegated listener at the panel root serves every clickable thing the
// markdown renderer emits. Code-block copy buttons live inside `v-html`
// output that is rebuilt on each streamed token, so they can only be reached
// by delegation — a per-button listener would be dropped on every re-render.
function handlePanelClick(e: MouseEvent): void {
  if (inlineMentions.handleClick(e)) return
  if (handleCodeCopyClick(e)) return
  if (handleAppLinkClick(e)) {
    if (panelEl.value) rememberMention(panelEl.value, props.chatId, e.target)
    return
  }
  if (handleOpenLocalFileClick(e, (m) => errorToast(store, t => [t('Could not open file'), m]))) return
  handleFileLinkClick(e)
}

// The live row stays one short line: the step (in the label) and how long
// the turn has been running. Counts and tokens belong to the finished turn's
// summary and footer, where they no longer change every second.
const liveTraceMetaParts = computed(() => {
  const parts: { key: string; text: string; shortText?: string; isImportant?: boolean }[] = []
  const startedAt = view.currentStreamStartedAt
  if (startedAt) {
    const elapsed = nowTs.value - startedAt
    if (elapsed >= 0) parts.push({ key: 'duration', text: formatDuration(elapsed), isImportant: true })
  }
  return parts
})

// Permission lines still waiting for an answer. An answered one stays in the
// trace as history but is no longer the current step (#1618).
const openPermissionLines = computed(() => new Set(
  pendingApprovals.value.flatMap(p => activityLines(permissionActivityLine(p.tool_name, p.message))),
))
// The Working line and toggle need only presence. Keep hidden deltas out
// of the prefix comparison and timer; opening either disclosure reads now.
const hasLiveThinking = computed(() => Boolean(view.currentStreamingThinking))
const thinkingSource = computed(() => liveTraceOpen.value && thinkingExpanded.value ? view.currentStreamingThinking : '')
const liveTool = computed(() => {
  const last = view.currentTimeline.at(-1)
  return last?.kind === 'tool'
    ? liveToolStep(activityLines(last.content), last.tool_use_ids, openPermissionLines.value, new Set(view.currentDeniedToolUseIds), last.completedIds)
    : null
})
const liveStepLabel = computed(() => {
  if (hasLiveThinking.value) return ''
  const last = view.currentTimeline[view.currentTimeline.length - 1]
  if (!last) return ''
  if ((last.kind === 'shell' || last.kind === 'subagent') && last.card.state === 'running') return LIVE_STEP_PLACEHOLDER
  if (last.kind === 'filecard' && last.file_path && !last.latestCallDone) {
    const name = fileCardBasename(last.file_path)
    return t('Editing {name}').replace('{name}', () => name)
  }
  if (last.kind === 'schedule') return last.card.action === 'create' ? t('Created a schedule') : t('Updated a schedule')
  return liveTool.value?.label || ''
})
// A running card can have no detail yet. Once it settles, return to Thinking.
const LIVE_STEP_PLACEHOLDER = '…'
// The main agent is waiting rather than producing: its own text has ended
// (a later event committed it to the timeline, or a subagent spoke since),
// or a subagent's events are the latest while its card is the last step.
const liveIsWaiting = computed(() => {
  if (hasLiveThinking.value) return false
  const subagentActive = Boolean(view.currentSubagentActivity)
  if (view.currentStreamingText) return subagentActive
  const last = view.currentTimeline[view.currentTimeline.length - 1]
  return last?.kind === 'text' || (last?.kind === 'subagent' && subagentActive)
})
// What the turn waits on, from live evidence only: the newest step of the
// subagent whose events are the latest, running agents the engine tracks, that
// subagent without a step to name, then running shells. With none, the plain
// word, never a step that already ended.
// The live subagent card whose events are the turn's latest, if its call is in the trace.
const activeSubagentCard = computed(() => {
  const id = view.currentSubagentActivity
  if (!id) return null
  for (const entry of view.currentTimeline) {
    if (entry.kind === 'subagent' && entry.card.tool_use_id === id) return entry.card
  }
  return null
})
// That subagent's newest step in words ("Reading a.py", the command it runs).
const activeSubagentStep = computed(() => {
  const step = activeSubagentCard.value?.steps.at(-1)
  if (!step) return ''
  if (step.kind === 'file') return t('Editing {name}').replace('{name}', () => fileCardBasename(step.file_path))
  return describeToolStep(step.line)
})
// "Subagent · <step>"; with several subagents in the turn, its description names it.
const activeSubagentPreview = computed(() => {
  const card = activeSubagentCard.value
  const step = activeSubagentStep.value
  if (!card || !step) return ''
  const cards = view.currentTimeline.filter(entry => entry.kind === 'subagent').length
  const who = cards > 1 && card.description ? card.description : t('Subagent')
  return `${who} · ${step}`
})
const liveWaitingPreview = computed(() => {
  if (activeSubagentPreview.value) return activeSubagentPreview.value
  const agents = runningWork.value.agents.length
  if (agents) return agents === 1 ? t('Waiting for background agent…') : t('Waiting for {n} background agents…').replace('{n}', String(agents))
  if (view.currentSubagentActivity) return t('Waiting for subagent…')
  const shells = runningWork.value.shells.length
  if (shells) return shells === 1 ? t('Waiting for background shell…') : t('Waiting for {n} background shells…').replace('{n}', String(shells))
  return t('Waiting…')
})
const liveStepPreview = computed(() => {
  if (hasLiveThinking.value) return t('Thinking…')
  if (liveIsWaiting.value) return liveWaitingPreview.value
  if (view.currentStreamingText) return t('Writing response…')
  const last = view.currentTimeline[view.currentTimeline.length - 1]
  if (last?.kind === 'status') return last.content
  return liveStepLabel.value || t('Thinking…')
})
// Key the selected activity, not its rendered description: IDs distinguish
// repeated same-label tools, and the line index covers providers with no IDs.
// Live phases get a stable key, so token additions and clock ticks never slide.
const liveStepIdentity = computed(() => {
  if (hasLiveThinking.value) return 'phase:thinking'
  if (liveIsWaiting.value) return `phase:waiting:${liveWaitingPreview.value}`
  if (view.currentStreamingText) return 'phase:response'
  const last = view.currentTimeline[view.currentTimeline.length - 1]
  if (!last || (last.kind !== 'status' && !liveStepLabel.value)) return 'phase:thinking'
  const entryIndex = view.currentTimeline.length - 1
  if (last.kind === 'tool') return `activity:${entryIndex}:tool:${liveTool.value?.key}`
  if (last.kind === 'filecard') return `activity:${entryIndex}:file:${last.tool_use_id || last.file_path}`
  return `activity:${entryIndex}:${last.kind}`
})

// The main agent's latest text step, shown under the Working line: the text
// it is writing now, or else the newest text step a later call ended. A
// subagent's words never reach either. It may turn out to be the reply; the
// turn's end then hands it over to the reply bubble in place.
// Primitives throughout: a tool line or a clock tick re-runs the scan but not
// the markdown below it.
const liveCommittedText = computed(() => {
  const timeline = view.currentTimeline
  let count = 0
  let last = -1
  for (let i = 0; i < timeline.length; i++) {
    if (timeline[i].kind === 'text') {
      count++
      last = i
    }
  }
  return { count, last }
})
const liveCommittedIndex = computed(() => liveCommittedText.value.last)
const liveCommittedCount = computed(() => liveCommittedText.value.count)
// Both disclosures consume the same snapshot. Only growing prefixes wait;
// replacements, commits and chat/turn boundaries must be visible immediately.
const LIVE_UPDATE_RENDER_MS = 100
const liveText = ref('')
const visibleThinking = ref('')
let liveUpdateTimer: ReturnType<typeof setTimeout> | null = null
function flushLiveUpdate(): void {
  if (liveUpdateTimer !== null) clearTimeout(liveUpdateTimer)
  liveUpdateTimer = null
  liveText.value = view.isStreaming ? view.currentStreamingText : ''
  visibleThinking.value = view.isStreaming ? thinkingSource.value : ''
}
watch(
  [() => props.chatId, () => view.isStreaming, liveCommittedCount, () => view.currentStreamingText, thinkingSource],
  ([id, streaming, count, text, thinking], [oldId, wasStreaming, oldCount, oldText, oldThinking]) => {
    if (!streaming || !wasStreaming || id !== oldId || count !== oldCount
      || (text !== oldText && (!oldText?.trim() || !text.startsWith(oldText)))
      || (thinking !== oldThinking && (!oldThinking || !thinking.startsWith(oldThinking)))) {
      flushLiveUpdate()
    } else if (liveUpdateTimer === null) {
      liveUpdateTimer = setTimeout(flushLiveUpdate, LIVE_UPDATE_RENDER_MS)
    }
  }, { immediate: true },
)
onBeforeUnmount(() => { if (liveUpdateTimer !== null) clearTimeout(liveUpdateTimer) })
const liveUpdateStreaming = computed(() => Boolean(liveText.value.trim()))
// Which text step this is: its place among the turn's text steps. A streaming
// step keeps the same key once committed, so it does not remount or re-fade.
const liveUpdateKey = computed(() => liveUpdateStreaming.value ? liveCommittedCount.value : liveCommittedCount.value - 1)
const liveUpdateSource = computed(() => {
  if (liveUpdateStreaming.value) return liveText.value
  const entry = view.currentTimeline[liveCommittedIndex.value]
  return entry?.kind === 'text' ? entry.content : ''
})
// Never fill the settled trace cache with partial prefixes.
const liveThinkingHtml = computed(() => renderTraceMarkdown(visibleThinking.value))
const liveUpdateHtml = computed(() => {
  const text = liveUpdateSource.value
  if (!text) return ''
  return liveUpdateStreaming.value ? renderTraceMarkdown(text) : renderMarkdown(text)
})
// An open trace already shows the update as its newest text step.
const showLiveUpdate = computed(() => view.isStreaming && !liveTraceOpen.value && Boolean(liveUpdateSource.value))
const liveUpdateBodyEl = ref<HTMLElement>()
const liveUpdateExpanded = ref(false)
const liveUpdateOverflows = ref(false)
const liveUpdateAnnouncement = ref('')
const LIVE_UPDATE_ANNOUNCE_CHARS = 600

// The clamp is measured, not guessed from length, so a short update never
// gets a Show more and a clipped one always does. Streaming text is
// re-measured on each render, since the clipped box no longer resizes.
function measureLiveUpdate(): void {
  const el = liveUpdateBodyEl.value
  if (!el) {
    liveUpdateOverflows.value = false
    return
  }
  if (liveUpdateExpanded.value) return
  liveUpdateOverflows.value = el.scrollHeight > el.clientHeight + 1
}
useResizeObserver(liveUpdateBodyEl, measureLiveUpdate)

// Keep Show more until the replacement is measured. Removing it even for
// the layout read in measureLiveUpdate clamps scrollTop, then restoring it
// leaves both observed boxes the same size, with no resize to follow.
watch([() => props.chatId, liveUpdateKey], () => {
  liveUpdateExpanded.value = false
})
// Announced once per text step, when it is finished rather than per token.
// Opening another chat is not a new step: its latest one is on screen,
// unannounced. A step that ends as the reply is announced as the reply.
watch(() => [props.chatId, liveCommittedIndex.value] as const, ([chatId, index], [previousChat]) => {
  if (index < 0 || chatId !== previousChat) {
    liveUpdateAnnouncement.value = ''
    return
  }
  const entry = view.currentTimeline[index]
  const words = plainText(entry?.kind === 'text' ? entry.content : '')
  const clipped = words.length > LIVE_UPDATE_ANNOUNCE_CHARS ? `${words.slice(0, LIVE_UPDATE_ANNOUNCE_CHARS).trimEnd()}…` : words
  liveUpdateAnnouncement.value = clipped ? t('Update: {text}').replace('{text}', () => clipped) : ''
})
watch([liveUpdateBodyEl, liveUpdateKey, () => showLiveUpdate.value ? liveUpdateSource.value : ''], measureLiveUpdate, { flush: 'post' })

function toggleLiveUpdate(): void {
  const expanding = !liveUpdateExpanded.value
  liveUpdateExpanded.value = expanding
  if (!expanding) return
  // The reader opened it to read on: keep the transcript where it is rather
  // than following the tail past the text they just revealed.
  const el = messagesEl.value
  if (!el) return
  const top = el.scrollTop
  nextTick(() => {
    el.scrollTop = top
    lastScrollTop = top
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 4) {
      isNearBottom.value = false
    }
  })
}

// Image extensions get routed through openImage so the binary streams
// directly instead of round-tripping through the text endpoint. Everything
// else (markdown, code, config, plain text) goes through `open`. Binary
// formats the viewer doesn't render (PDF, docx, xlsx, pptx, zip) fall
// through to `open`, which will 415 and show a clear error.
function openFileCard(filePath: string): void {
  if (!filePath) return
  // Archiving moves an artifact's folder, so an older link follows it.
  const artifactId = managedArtifactId(filePath)
  filePath = (artifactId && railFiles.value.find(row => row.artifactId === artifactId)?.file_path) || filePath
  const cid = chat.value?.chat_id || ''
  if (isImageFilePath(filePath)) {
    fileViewer.openImage(filePath, cid)
  } else {
    fileViewer.open(filePath, null, cid)
  }
}

/** A message attachment is served at `/api/images/<ref>`, outside the
 *  workspace sandbox, so the viewer opens the URL rather than a path. */
function openMessageImage(ref: string, event?: MouseEvent): void {
  const data = ref.startsWith('data:')
  fileViewer.openImageUrl(
    data ? ref : `/api/images/${ref}`,
    data ? 'image' : ref,
    chat.value?.chat_id || '',
    event?.currentTarget instanceof HTMLElement ? event.currentTarget : null,
  )
}

const TurnTimingDetail = defineAsyncComponent(() => import('./TurnTimingDetail.vue'))
const timingReply = ref<string | null>(null)
watch(() => props.chatId, () => { timingReply.value = null })

/** Fold a turn's footer facts into one record.
 *
 * The fields do not arrive together. The merged final-answer row carries
 * `effective_model` and `usage`; `_overlay_assistant_timings` puts `sent_at`
 * and `duration_ms` on whichever assistant row ends the turn; and which of
 * those becomes the turn's *last rendered* bubble depends on phase tagging.
 * Take the last non-empty value for each field so the footer is complete
 * wherever its parts came from.
 *
 * ``base`` carries what an earlier flush of the SAME turn already found: a
 * mid-turn system row (a client notice, an interrupt marker) splits one turn
 * across two flushes, and the halves rarely both carry every field.
 */
function turnMetaFrom(buffer: ChatMessage[], base: TurnMeta | null = null): TurnMeta | null {
  const meta: TurnMeta = { ...(base ?? {}) }
  for (const m of buffer) {
    if (m.role !== 'assistant') continue
    if (m.timestamp) meta.timestamp = m.timestamp
    if (m.duration_ms) meta.duration_ms = m.duration_ms
    if (m.duration_ms != null || m.turn_timing || m[localPaint]) {
      meta.timing = m.turn_timing || m[localPaint]?.ms != null ? m : undefined
    }
    if (m.effective_model) meta.effective_model = m.effective_model
    if (m.usage) meta.usage = m.usage
  }
  return Object.keys(meta).length ? meta : null
}

/** Put the turn's footer on the last assistant bubble it produced — once.
 *
 * Anything earlier is mid-turn: labelling it with the turn's cost read as the
 * price of that fragment, and left the reply the user actually ends on bare.
 * The walk clears the footer off every earlier bubble of the same turn rather
 * than only setting it on the last one, because a turn split by a mid-turn
 * system row flushes twice and the first flush has already attached one.
 */
function attachTurnMeta(items: RenderItem[], meta: TurnMeta | null): void {
  if (!meta) return
  let last: RenderItem | null = null
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind === 'user') break
    if (item.kind !== 'assistant') continue
    if (last) delete item.meta
    else last = item
  }
  if (last && last.kind === 'assistant') last.meta = meta
}

// History prepends and index refreshes rebuild the list. Lex each unchanged
// reply only once, and release the cached paths when its row leaves memory.
const replyLinks = new WeakMap<ChatMessage, { text: string; paths: string[] }>()
function deliveredLinks(message: ChatMessage) {
  const cached = replyLinks.get(message)
  if (cached?.text === message.content) return cached.paths
  const paths = replyFileLinks(message.content)
  replyLinks.set(message, { text: message.content, paths })
  return paths
}

const renderItems = computed<RenderItem[]>(() => {
  const items: RenderItem[] = []
  let buffer: ChatMessage[] = []

  let currentTurnIndex: number | null = null
  // The current turn's footer facts, carried across flushes of one turn.
  let turnMeta: TurnMeta | null = null

  const flushTurn = (isFinal = false) => {
    if (!buffer.length) return
    // Accumulated before any early return below, so a turn split across two
    // flushes still ends with one complete footer on its last bubble.
    turnMeta = turnMetaFrom(buffer, turnMeta)
    // Prefer the last non-progress assistant text as the final reply so Claude
    // "Now let me…" narration folds into Activity; fall back to the last text
    // so a short clarifying question still surfaces. Matches buildTurnParts.
    const finalIdx = findFinalAnswerIndex(buffer)
    const finalMsg = finalIdx >= 0 ? buffer[finalIdx] : null
    const trailing = finalIdx >= 0 ? buffer.slice(finalIdx + 1) : []
    const interrupted = finalMsg && isInterruptedTail(finalMsg, trailing)
    const links = finalMsg && !finalMsg.is_error && !interrupted ? deliveredLinks(finalMsg) : []
    const turnOutputs = collectTraceOutputs(buffer, outputRepoRoots.value, links, chatArtifacts.value)

    // If narration is followed by `_thinking` blocks, the turn was interrupted
    // mid-thought. Fold everything into a trace so the user doesn't see a
    // standalone bubble that's actually mid-reasoning. A substantive reply
    // followed by a reasoning-only step is still the answer.
    //
    // BUT: trailing-only `_activity` (tool calls) does NOT mean the turn was
    // interrupted. A model commonly emits its final answer text and then runs
    // bookkeeping tools (TodoWrite, etc.) that produce no further user-facing
    // text. In that case the answer text is the real reply and must render as
    // a normal assistant bubble; the trailing tools just join the trace.

    if (interrupted) {
      items.push(withKey({
        kind: 'trace',
        steps: buffer.slice(),
        turnIndex: currentTurnIndex ?? undefined,
        ...(turnOutputs.length ? { outputs: turnOutputs } : {}),
      }))
      buffer = []
      return
    }

    // The in-flight turn is already drawn by the live stream trace block
    // (`view.currentTimeline`), so drop its buffer rather than emitting a
    // second, static copy. Only the trailing turn is in flight — earlier turns
    // keep their trace even when they never produced an answer bubble (the
    // user hit Stop, or the turn ended in tool calls only). A wake stream has
    // no user row of its own, so the trailing turn is the settled one before
    // it and stays drawn.
    if (isFinal && view.isStreaming && !view.isWakeStreaming) {
      buffer = []
      return
    }

    // Earlier explicitly completed replies are bubbles of their own; the rest
    // is Activity. Only the final reply owns the turn footer and Outputs.
    const turnItems: RenderItem[] = buildTurnParts(buffer, finalIdx).map((part) =>
      part.kind === 'assistant'
        ? withKey({ kind: 'assistant', msg: part.msg, turnIndex: currentTurnIndex ?? undefined })
        : withKey({ kind: 'trace', steps: part.steps, turnIndex: currentTurnIndex ?? undefined }),
    )
    // When there's no answer bubble, file outputs belong to the one Activity
    // trace that sits right before the reply. Reuse the trailing trace if
    // there is one; otherwise mint an empty one so the outputs still have a
    // home adjacent to the answer.
    const needsHost = (!finalMsg || finalMsg.is_error) && turnOutputs.length > 0
    const last = turnItems[turnItems.length - 1]
    let host = last && last.kind === 'trace' ? last : null
    if (!host && needsHost) {
      host = withKey({ kind: 'trace', steps: [], turnIndex: currentTurnIndex ?? undefined })
      turnItems.push(host)
    }
    if (host) {
      if ((!finalMsg || finalMsg.is_error) && turnOutputs.length) host.outputs = turnOutputs
    }
    for (const it of turnItems) items.push(it)
    if (finalMsg) {
      items.push(withKey({
        kind: 'assistant',
        msg: finalMsg,
        turnIndex: currentTurnIndex ?? undefined,
        ...(turnOutputs.length && !finalMsg.is_error ? { outputs: turnOutputs } : {}),
      }))
    }
    attachTurnMeta(items, turnMeta)
    buffer = []
  }

  for (const msg of view.activeMessages) {
    if (msg.role === 'user') {
      flushTurn()
      currentTurnIndex = typeof msg.turn_index === 'number'
        ? msg.turn_index
        : currentTurnIndex === null ? 0 : currentTurnIndex + 1
      turnMeta = null
      items.push(withKey({ kind: 'user', msg, turnIndex: currentTurnIndex }))
    } else if (
      msg.role === 'system'
      && msg.tool_name !== '_activity'
      && msg.tool_name !== '_thinking'
      && msg.tool_name !== '_filecard'
      && msg.tool_name !== '_subagent'
      && msg.tool_name !== '_shell'
      && msg.tool_name !== '_schedule'
    ) {
      flushTurn()
      items.push(withKey({ kind: 'system', msg }))
    } else {
      // assistant text, _activity tool block, _thinking note, or _filecard:
      // part of the current turn's trace.
      buffer.push(msg)
    }
  }
  flushTurn(true)
  return dedupeRenderItemKeys(items)
})

// Prepending history shifts render indices, and a reload can replace the
// optimistic step text/timestamps. Track each disclosure by its turn and
// position within that turn (a turn can contain several replies).
const traceKeys = computed(() => {
  let turn: string | number | undefined
  let ordinal = 0
  return renderItems.value.map(item => {
    if (item.kind === 'user') {
      turn = item.msg.turn_index ?? item.key
      ordinal = 0
    }
    return item.kind === 'trace' && turn !== undefined ? `${turn}:${ordinal++}` : item.key
  })
})

// Completed final reply bubbles are the only discovery input; the trace,
// system rows and an errored reply are never scanned for mentions.
const assistantBubbleMessages = computed(() => renderItems.value
  .filter((i): i is RenderItem & { kind: 'assistant' } => i.kind === 'assistant' && !i.msg.is_error)
  .map(i => i.msg))
const fileMentions = useFileMentions(() => fileMentionContext.value, () => assistantBubbleMessages.value, () => view.isStreaming)
const transcriptEmpty = computed(() => renderItems.value.length === 0)

// Server history can replace the optimistic timestamp. Keep the turn and
// reply fingerprint stable across navigation without retaining conversation text.
const voiceKeys = new WeakMap<ChatMessage, { text: string; hash: number }>()
function readAnswer(event: MouseEvent, item: RenderItem & { kind: 'assistant' }) {
  const row = (event.currentTarget as HTMLElement).closest('.message-row')
  voice.read(voiceKey(item), item.msg.content, row?.querySelector('.message-content'))
}
function voiceKey(item: RenderItem & { kind: 'assistant' }) {
  const text = item.msg.content
  const cached = voiceKeys.get(item.msg)
  if (cached?.text === text) return `${item.turnIndex}:${cached.hash}`
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash, 31) + text.charCodeAt(i) | 0
  voiceKeys.set(item.msg, { text, hash })
  return `${item.turnIndex}:${hash}`
}
const lastVoiceReply = computed(() => {
  const items = renderItems.value
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind === 'assistant' && !item.msg.is_error && !item.msg.background_progress && item.msg.content?.trim()) {
      return { key: voiceKey(item), text: item.msg.content }
    }
  }
  return undefined
})
const voiceModeBlocked = computed(() =>
  !!chat.value?.archived || modeWritePending.value
  || store.chatNeedsInput(props.chatId) || !!activeCapabilityQuestions.value.length || !!needsYouActions.value.length,
)
const composerActionBlocked = computed(() => reviewImages.value || voiceModeBlocked.value || uploadsInFlight.value)
let voiceAttachmentFailed = false
const voiceOptionsOpen = ref(false)
const router = useRouter()
const voiceState = {
  // A warm panel can mount before router.push commits. Start capture only
  // after the destination chat owns the URL, regardless of the native host.
  get handoffPending() { return router?.currentRoute?.value.params.chatId !== props.chatId },
  get archived() { return !!chat.value?.archived },
  get active() { return !props.inactive && !!chat.value },
  // Staged attachments ride on the spoken message; only typed text is an
  // unsent draft that keeps voice mode from opening or sending over it.
  get hasDraft() { return !!inputText.value.trim() },
  get requiresManualSend() { return voiceOptionsOpen.value || hasComposerContent.value || uploadsInFlight.value || reviewImages.value },
  get blocked() { return voiceModeBlocked.value },
  get loading() { return view.messageHistoryLoading },
  get streaming() { return view.isStreaming },
  get queued() { return store.queuedFor(props.chatId).some(entry => !entry.waiting) },
  get liveText() { return view.isStreaming ? view.currentStreamingText : '' },
  get commentary() { return store.isCommentaryFor(props.chatId) },
  get reply() { return lastVoiceReply.value },
  // Read outside rendering, so the row is on the page.
  replyBody: (key: string) => messagesEl.value?.querySelector(`[data-voice-key="${key}"]`)
    ?.closest('.message-row')?.querySelector('.message-content'),
  revealReading(range: Range) {
    const root = messagesEl.value
    if (!root || !root.contains(range.startContainer)) return
    const rect = range.getBoundingClientRect()
    const top = root.scrollTop + rect.top - root.getBoundingClientRect().top -
      Math.max(0, (root.clientHeight - rect.height) / 2)
    // Keep a history refresh from following the tail past the spoken words.
    isNearBottom.value = false
    root.scrollTop = top
    lastScrollTop = root.scrollTop
    checkScroll()
  },
  get update() {
    if (!view.isStreaming) return ''
    const step = view.currentTimeline[liveCommittedIndex.value]
    return step?.kind === 'text' ? step.content : ''
  },
}
const voice = composerDictation.connect({
  key: props.chatId,
  state: voiceState,
  liftOnSend: true,
  resize: () => autoResize(),
  focus: () => focusComposer(),
  send: text => {
    if (composerActionBlocked.value || voiceAttachmentFailed || inputText.value.trim()) return false
    inputText.value = text
    return !!send(voice.sound)
  },
  submit: () => send(),
  persist: () => composer.persistDraft(),
  chatId: props.chatId,
})
watch(() => props.chatId, composerDictation.clearCorrections, { flush: 'sync' })
const showVoiceButtons = computed(() => voice.available && !voiceState.blocked)
const voiceDockOpen = computed(() => voice.open && !voice.inline)
watch(voiceDockOpen, open => {
  if (!open) {
    voiceAttachmentFailed = false
    voiceOptionsOpen.value = false
  }
}, { flush: 'sync' })

// Below the width where the full composer bar still fits on one row, the bar
// becomes the primary action plus one options button. Measured from the real
// controls, so it only collapses when there is no space.
const composerOptionsBtn = ref<HTMLButtonElement | null>(null)
const compactTypingBar = ref(false)
const compactComposerBar = computed(() => voiceDockOpen.value || compactTypingBar.value)
const chatLoops = computed(() => (chat.value?.archived
  ? []
  : loopsForChat(taskStore.schedules, chat.value?.chat_id || '')))
const loopMenuLabel = computed(() => {
  const loops = chatLoops.value
  if (!loops.length) return ''
  if (loops.length > 1) return t('{n} loops').replace('{n}', String(loops.length))
  return loopSummary(loops[0], nowTs.value)
})
const modelMenuDetail = computed(() => [chipModelLabel.value, chipThinkingLabel.value]
  .filter(Boolean).join(' · ') || chipProviderLabel.value || t('Loading model…'))
const showStartVoiceMenu = computed(() => showVoiceButtons.value && voice.voiceModeAvailable && !hasMessageText.value
  && !view.isStreaming && !voice.inline && !voice.preparing)
const hiddenComposerState = computed(() => chatLoops.value.length > 0
  || runningWork.value.agents.length > 0 || runningWork.value.shells.length > 0
  || voice.inline || voice.preparing)

function openComposerModelPicker() {
  pickerMode.value = 'normal'
  recoveryContext.value = null
  stagedThinkingLevel.value = null
  showModelPicker.value = true
}

function handleComposerDictate() {
  if (voice.preparing || (voice.inline && voice.finishing)) {
    voice.requestEnd()
    return
  }
  if (voice.inline) voice.submit()
  else startDictation()
}

function openComposerLoop() {
  if (chatLoops.value.length > 1) {
    void router.push('/automations/loops')
    return
  }
  const [loop] = chatLoops.value
  if (loop) void router.push(`/schedules/${loop.schedule_id}`)
}

async function stopComposerLoop() {
  const [loop] = chatLoops.value
  if (!loop || chatLoops.value.length !== 1) return
  const source = { chatId: props.chatId, scheduleId: loop.schedule_id, workspace: loop.workspace || store.activeWorkspace }
  try {
    await taskStore.deleteSchedule(loop.schedule_id)
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) await taskStore.fetchSchedules().catch(() => undefined)
    else errorToast(store, t => [t('Could not stop the loop'), t('Try again.')], { source })
  }
}

function fullComposerBarFits(bar: HTMLElement): boolean {
  if (!bar.clientWidth) return true
  const hadCompact = bar.classList.contains('composer-bar--compact')
  if (hadCompact) bar.classList.remove('composer-bar--compact')
  try {
    const style = getComputedStyle(bar)
    const rect = bar.getBoundingClientRect()
    const left = rect.left + parseFloat(style.paddingLeft || '0')
    const right = rect.right - parseFloat(style.paddingRight || '0')
    const controls = Array.from(bar.children).filter((el): el is HTMLElement => {
      if (!(el instanceof HTMLElement)) return false
      const s = getComputedStyle(el)
      if (s.display === 'none' || s.visibility === 'hidden') return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
    if (!controls.length) return true
    const centers = controls.map(el => {
      const r = el.getBoundingClientRect()
      return r.top + r.height / 2
    })
    const oneRow = Math.max(...centers) - Math.min(...centers) <= 4
    const inside = controls.every(el => {
      const r = el.getBoundingClientRect()
      return r.left >= left - 1 && r.right <= right + 1
    })
    return oneRow && inside && bar.scrollWidth <= bar.clientWidth + 1
  } finally {
    if (hadCompact) bar.classList.add('composer-bar--compact')
  }
}

function syncComposerBarFit() {
  const bar = composerBarEl.value
  if (!bar || showModelPicker.value || voiceDockOpen.value) return
  compactTypingBar.value = !fullComposerBarFits(bar)
}

let composerBarObserver: ResizeObserver | null = null
let composerBarWidth = -1
onMounted(() => {
  void nextTick(() => {
    const bar = composerBarEl.value
    if (!bar) return
    composerBarWidth = bar.clientWidth
    if (typeof ResizeObserver !== 'undefined') {
      composerBarObserver = new ResizeObserver(entries => {
        const width = entries.find(entry => entry.target === bar)?.contentRect.width ?? bar.clientWidth
        if (Math.abs(width - composerBarWidth) < 0.5) return
        composerBarWidth = width
        syncComposerBarFit()
      })
      composerBarObserver.observe(bar)
      if (bar.parentElement) composerBarObserver.observe(bar.parentElement)
    }
    syncComposerBarFit()
  })
})
onBeforeUnmount(() => { composerBarObserver?.disconnect() })
watch([
  inputText, hasComposerContent, showStopAction, showVoiceButtons,
  () => voice.inline, () => voice.preparing, () => voice.dictationPaused, voiceDockOpen,
  () => activeModelId.value, chipModelLabel, chipProviderLabel, chipThinkingLabel, loopMenuLabel,
  () => runningWork.value.agents.length, () => runningWork.value.shells.length,
  () => chatLoops.value.length, questionCardVisible,
], () => { void nextTick(syncComposerBarFit) }, { flush: 'post' })
watch(showModelPicker, (open, wasOpen) => {
  if (open) return
  void nextTick(syncComposerBarFit)
  if (!wasOpen || !compactComposerBar.value) return
  void nextTick(() => {
    const active = document.activeElement
    if (!active || active === document.body) composerOptionsBtn.value?.focus({ preventScroll: true })
  })
}, { flush: 'post' })

useQuickActions({
  chatId: props.chatId,
  ready: () => voiceState.active && store.activeChatId === props.chatId && showVoiceButtons.value
    && !voiceState.loading && store.hasConfirmedEmptyHistory(props.chatId)
    && !voiceState.streaming && !voiceState.queued && !voice.open
    && !chat.value.user_turn_count && transcriptEmpty.value && !hasComposerContent.value && !uploadsInFlight.value
    && !inputText.value && !!inputEl.value,
  chat: focusComposer,
  dictate: startDictation,
  voice: () => voice.start(),
})

// One consistent full-screen state for "this chat isn't ready to show yet" —
// previously this forked three ways depending on whether stale cached
// messages happened to already be in the store (full skeleton vs. a small
// "Updating conversation…" banner stacked above them) or whether the fetch
// ran with the loading flag suppressed at all (silent background refresh —
// see loadMessages' `background` option), which could leave an incomplete
// transcript on screen with no visible signal. Once a turn is actively
// streaming, the live Activity/typing UI is the better indicator, so that
// takes over instead of hiding the transcript. With nothing to show yet (an
// engine-started turn whose echo has not arrived) the live UI has no user turn
// to sit under, and "Start with a request" would be a lie, so the skeleton stays.
const blockingHistoryLoad = computed(() =>
  view.messageHistoryLoading && (!view.isStreaming || transcriptEmpty.value))

// Watcher: keep highlights in sync with the pending list and message DOM.
watch(
  () => [view.pendingChatComments.length, renderItems.value.length] as const,
  ([n]) => {
    if (n === 0) {
      commentBubbleById.clear()
      editingChatCommentId.value = null
    }
    nextTick(() => applyHighlights())
  },
  { flush: 'post' }
)

// Force-scroll to bottom when switching to a different chat.
watch(() => props.chatId, () => {
  if (commentDraft.value) cancelChatComment()
  if (editingChatCommentId.value) cancelEditChatComment()
  isNearBottom.value = true
  resetLiveTraceState()
  openTraces.value = {}
  openOutputs.value = {}
  // The dock disclosure is per-chat state; carrying it across a switch meant a
  // chat you never expanded opened with its dock already open.
  dockExpanded.value = false
  nextTick(scrollToBottom)
})

// The transcript replacing the loading skeleton is the moment the real height
// arrives, and it can happen after the switch has already scrolled.
watch(blockingHistoryLoad, (loading, wasLoading) => {
  if (!loading && wasLoading) nextTick(stickToBottomIfNeeded)
})

watch([messagesEl, () => props.chatId, blockingHistoryLoad], async ([root, id, loading], _, onCleanup) => {
  if (!root || !id || loading) return
  let current = true
  let stop: (() => void) | undefined
  onCleanup(() => { current = false; stop?.() })
  await nextTick()
  if (!current) return
  stop = restoreMention(panelEl.value || root, id, () => {
    cancelStartupFocus()
    lastScrollTop = root.scrollTop
    isNearBottom.value = root.scrollHeight - root.clientHeight - root.scrollTop <= 1
  }, () => { dockExpanded.value = true })
}, { flush: 'post' })

watch(() => view.isStreaming, (streaming) => {
  if (streaming) resetLiveTraceState()
})

function finishedTraceIndex() {
  const items = renderItems.value
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === 'user') break
    if (items[i].kind === 'trace') return i
  }
  return -1
}

// Only the first patch replacing Working can hand its visible text to a
// newly mounted disclosure. A history refresh must never replay the fold.
const foldingTrace = ref<{ key: string; preview: string }>()
function foldWorkingRow() {
  if (!isNearBottom.value || blockingHistoryLoad.value ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  const live = messagesEl.value?.querySelector('.trace-block.live .live-preview')
  if (!live) return
  const idx = finishedTraceIndex()
  const answer = renderItems.value[idx + 1]
  if (idx < 0 || answer?.kind !== 'assistant' || answer.msg.is_error || openTraces.value[traceKeys.value[idx]]) return
  foldingTrace.value = { key: renderItems.value[idx].key, preview: live.textContent ?? '' }
  nextTick(() => { foldingTrace.value = undefined })
}

// Hold the finished turn's trace open until the reader returns to the bottom.
function holdTraceOpen() {
  const traceIdx = finishedTraceIndex()
  if (traceIdx < 0) return
  checkScroll()
  const key = traceKeys.value[traceIdx]
  openTraces.value = { ...openTraces.value, [key]: true }
  pendingCollapseKey.value = key
  if (!isNearBottom.value) pendingCollapseArmed.value = true
}

// Keep the live trace body on its newest step unless the user scrolled up in it.
watch(
  [
    liveTraceBodyEl,
    () => liveTraceOpen.value ? view.currentTimeline.length : 0,
    () => liveTraceOpen.value ? liveStepIdentity.value : '',
    () => liveTraceOpen.value ? liveText.value : '',
    visibleThinking,
  ],
  () => {
    const body = liveTraceBodyEl.value
    if (body && liveBodyAtBottom.value) body.scrollTop = body.scrollHeight
  },
  { flush: 'post' },
)

// WebKit clamps scrollTop when the old tail unmounts, even if its replacement
// fits the old offset in the same patch. Both the live-to-final swap and the
// subsequent history refresh can do this. Preserve the pre-patch offset even
// when following: a same-height replacement won't trigger ResizeObserver.
watch(renderItems, () => {
  const el = messagesEl.value
  if (!el) return
  const top = el.scrollTop
  // A layout shrink can clamp the old tail just before history adds a row.
  // Record that confirmed bottom now, while we can still distinguish it
  // from an upward scroll awaiting its wheel event.
  if (isNearBottom.value && top < lastScrollTop && el.scrollHeight - el.clientHeight - top <= 4) {
    lastScrollTop = top
  }
  nextTick(() => {
    if (messagesEl.value === el && el.scrollTop < top) el.scrollTop = top
  })
})

// Auto-scroll only when the user is already near the bottom.
// Use direct scrollTop assignment instead of scrollIntoView — the latter
// can stop short of the absolute bottom with smooth scrolling, especially
// inside flex containers where the anchor is a zero-height child.
watch(
  [
    () => props.chatId, () => view.isStreaming, () => view.activeMessages.length,
    liveUpdateSource, visibleThinking, liveStepIdentity,
  ],
  ([id, streaming], [previousId, wasStreaming]) => {
    // The switch watcher owns that landing, even when streaming also flips.
    if (id !== previousId) return
    if (wasStreaming && !streaming && liveTraceOpen.value &&
        (!isNearBottom.value || !liveBodyAtBottom.value)) {
      nextTick(holdTraceOpen)
      return
    }
    if (wasStreaming && !streaming) foldWorkingRow()
    nextTick(() => {
      stickToBottomIfNeeded()
      checkScroll()
    })
  },
)

function handleInput(): void {
  autoResize()
  refreshComposerPickers()
}

function handleKeydown(e: KeyboardEvent) {
  // IME uses Enter to accept a candidate. Let the browser and composition
  // system finish that interaction before any picker or send logic runs.
  if (e.isComposing || e.keyCode === 229) return
  // During Dictate even an open picker must leave Enter to the textarea.
  if (voice.inline && e.key === 'Enter' && !e.metaKey && !e.ctrlKey) return
  // Mention navigation uses the same keyboard-first picker contract as slash
  // commands, but only consumes keys while an @ token is active.
  if (mentionPicker.handleKeydown(e)) return

  // Slash-command picker navigation takes precedence over send/newline.
  if (slash.visible.value) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      slash.move(1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      slash.move(-1)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      // Claim the key: Esc now closes the chat even while typing, so without
      // this the same press would dismiss the picker AND close the chat.
      e.stopPropagation()
      // Dismiss the picker only — never the draft. The trigger is caret-local
      // now, so the picker opens mid-message ("…and then run /rev"): clearing
      // inputText here wiped the whole message, and the draft-sync watcher
      // persisted the empty string, so it could not be recovered.
      slash.dismiss()
      return
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
      e.preventDefault()
      const cmd = slash.current()
      if (cmd) slash.insert(cmd, autoResize)
      return
    }
  }
  // Esc closes the chat from the composer. ChatLayout also binds Esc globally,
  // but that handler is gated on the route, so closing from here means it works
  // wherever the composer does. Losing the half-typed message is fine: drafts
  // are persisted per chat and restored when it reopens. The slash-command
  // picker above claims Esc first (and stops propagation) so it can dismiss
  // itself without also closing the chat.
  if (e.key === 'Escape') {
    e.preventDefault()
    // Claim it: ChatLayout's global handler would otherwise close the chat a
    // second time off the same press. Arrow keys already taught us what two
    // listeners on one key costs.
    e.stopPropagation()
    emit('close')
    return
  }

  // Recalling history is deliberately limited to the textarea's empty state
  // so ArrowUp/ArrowDown keep their normal cursor-navigation meaning while a
  // prompt is being edited. Once recall starts, the arrows walk that session's
  // bounded history and Down restores the draft that was present beforehand.
  if (!voice.inline && handlePromptHistoryKey(e)) return

  // Empty Enter acts on the first queue row independently of Enter-to-send.
  // Holding the key must not interrupt the turn that the first press started.
  const first = view.currentQueued[0]
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !(e.ctrlKey && e.metaKey)
    && first && !inputText.value && !hasComposerContent.value
    && !voice.open && !voice.inline && !composerActionBlocked.value) {
    e.preventDefault()
    if (!e.repeat) store.sendQueuedNow(chat.value.chat_id, [first.id], view.isStreaming)
    return
  }

  if (e.key === 'Enter' && enterSends() && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault()
    send()
    return
  }

  // Cmd+Enter (mac) / Ctrl+Enter (linux/win) sends the message. Bare Enter
  // inserts a newline: this avoids accidental sends, especially on phones
  // where Enter is the default virtual-keyboard action. Mid-stream sends are
  // queued and flushed when the current turn finishes.
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    send()
    return
  }
}

// Cmd/Ctrl+Enter offered by ChatLayout when the chord lands outside the
// composer. Attaching an image or a comment leaves focus on the control that
// closed, not the textarea, so the next press of the same chord -- the one that
// means "now send it" -- never reached handleKeydown, and a message that
// carried only attachments could not be sent from the keyboard at all. The
// caller has already screened out text fields, but the comment popovers'
// own Save/Cancel buttons are not text fields either -- while one is
// focused there, this must still decline so the button's own Enter
// activation runs instead of sending the unrelated composer draft.
function handleSendShortcut(): boolean {
  if (voice.open || chat.value.archived || !canSend.value) return false
  if (commentDraft.value || editingChatCommentId.value) return false
  send()
  return true
}

function handleInputFocus() {
  refreshComposerPickers()
  if (window.innerWidth < 768 && messagesEl.value) {
    // Wait for the keyboard animation, then scroll messages to the bottom
    // so the latest content sits above the input. Use direct scrollTop
    // assignment instead of scrollIntoView, which can trigger unwanted
    // page-level scroll on iOS and conflict with visualViewport sizing.
    const focusedAt = performance.now()
    setTimeout(() => {
      // A reader who scrolled since the focus keeps their place.
      if (readerPointerHeld || readerScrollUntil > focusedAt + READER_SCROLL_MS) return
      // Following the tail: let a wheel WebKit has yet to deliver explain a drop.
      if (isNearBottom.value) stickToBottomIfNeeded()
      else if (messagesEl.value) messagesEl.value.scrollTop = messagesEl.value.scrollHeight
    }, 300)
  }
}

const composing = ref(false)
const afterAnswer = computed(() => !blockingHistoryLoad.value && !view.isStreaming && !hasRunningWork.value
  && !inputText.value && !composing.value && !hasMessageOrRecording.value && !voice.open && !voice.preparing
  && !uploadsInFlight.value && !reviewImages.value && !view.currentQueued.length
  && renderItems.value.at(-1)?.kind === 'assistant')
const numberedRequest = computed(() => !questionCardVisible.value && !pendingApprovals.value.length
  ? needsYouActions.value.find(a => a.kind === 'request_input' && a.state === 'open' && a.input?.fields[0]?.choices?.length)
  : undefined)
const sentRevision = ref<string>()
let editingSuggestion = false
watch(inputText, text => { if (!text) editingSuggestion = false }, { flush: 'sync' })
const replyChoices = computed(() => {
  const current = chat.value
  const set = current?.reply_suggestions
  if (!set?.revision || set.revision === sentRevision.value || !afterAnswer.value || current.archived
    || modeWritePending.value || store.chatNeedsYou(current.chat_id) || activeCapabilityQuestions.value.length
    || activeQuestions.value.length || pendingApprovals.value.length || store.pendingQueueTakes[current.chat_id]?.length
    || commentDraft.value || editingChatCommentId.value || !set.items.length || set.items.length > 3) return []
  return set.items.map((item, index) => ({
    revision: set.revision, index, key: String(index + 1),
    text: 'reply' in item ? item.reply : `/${item.command}`,
    description: 'description' in item ? item.description : '',
  }))
})
useChatMotion(panelEl, view, () => ({
  inactive: props.inactive,
  question: questionCardVisible.value,
  stalled: !!store.chatStalled(props.chatId),
  revision: replyChoices.value[0]?.revision,
  uploads: uploads.value,
  liveOpen: liveTraceOpen.value,
}))
type ReplyChoice = typeof replyChoices.value[number]
function useReply(choice: ReplyChoice, edit: boolean) {
  // A poll may have replaced the choices before Vue has patched the buttons.
  if (replyChoices.value[choice.index] !== choice) return
  if (edit) {
    editingSuggestion = true
    inputText.value = choice.text
    focusComposer() // Keep the iOS focus request inside this tap.
    nextTick(() => { autoResize(); focusComposer() })
  } else if (send(false, choice)) {
    sentRevision.value = choice.revision
  }
}

// ChatLayout has already offered this digit to native questions and permissions.
// Activate the rendered control so a stale revision can't send a newer choice.
function handleChoiceShortcut(e: KeyboardEvent): boolean {
  if (e.repeat || !/^[1-9]$/.test(e.key)) return false
  const selector = numberedRequest.value ? '.input-request input' : '.reply-choices button'
  const control = panelEl.value?.querySelector<HTMLElement>(`${selector}[aria-keyshortcuts="${e.key}"]:enabled`)
  if (!control) return false
  if (!numberedRequest.value) {
    const bounds = messagesEl.value?.getBoundingClientRect()
    const row = control.getBoundingClientRect()
    if (!bounds || row.top < bounds.top || row.bottom > bounds.bottom) return false
  }
  control.click()
  return true
}

// Blurring on touch can move the composer under the finger before click.
// Keep activation on click so a cancelled drag never submits the draft.
function keepKeyboardForSend(event: MouseEvent) {
  if (touchKeyboard() && !showStopAction.value && document.activeElement === inputEl.value) {
    event.preventDefault()
  }
}

/** `spoken`: voice mode sends it and reads the reply aloud. */
function send(spoken = false, choice?: ReplyChoice) {
  if (chat.value.archived) return
  if (modeWritePending.value) return
  if (uploadsInFlight.value || reviewImages.value) return
  if (voice.inline) {
    voice.sendDictation()
    return
  }
  const text = choice?.text ?? trimPrompt(inputText.value)
  const hasAttachments = view.pendingImages.length > 0 || view.pendingFiles.length > 0
    || view.pendingComments.length > 0 || view.pendingChatComments.length > 0
  if (!text && !hasAttachments) return
  if (text) recordSentPrompt(chat.value.chat_id, choice?.text ?? inputText.value)
  // Always "queue": when a response is in flight the backend buffers and
  // flushes on turn end; for a fresh turn this starts it.
  let sendText = text
  if (!text && !view.pendingComments.length && !view.pendingChatComments.length) {
    // Images-only with no text and no comments: emit numbered references so
    // the user bubble has content and the model gets explicit image indices.
    sendText = view.pendingImages.map((_, i) => `[Image ${i + 1}]`).join(' ')
  }
  // When any comments exist and there is no typed text, sendMessage builds
  // the composed content from the comment blocks, so we pass an empty string
  // here. The user sees the actual content in their bubble, not a placeholder.
  const chatId = chat.value.chat_id
  const clear = () => composer.clearDraft(chatId)
  const corrections = composerDictation.corrections()
  const previous = view.activeMessages.at(-1)
  const lift = !choice && !spoken && !view.isStreaming && inputEl.value && !view.pendingComments.length
    && !view.pendingChatComments.length ? captureSendLift(inputEl.value) : undefined
  const interaction = choice
    ? { reply_suggestion_revision: choice.revision, reply_suggestion_index: choice.index }
    : hasAttachments ? undefined : editingSuggestion ? 'edited' : 'typed'
  const sent = interaction || corrections.length || spoken
    ? store.sendMessage(chatId, sendText, undefined, clear, corrections.length ? corrections : undefined, spoken, interaction)
    : store.sendMessage(chatId, sendText, undefined, clear)
  // If the send was deferred (chat WS is down), keep the text in the composer
  // and draft so the user doesn't lose it when the page updates/reloads.
  if (!sent) return
  const added = view.activeMessages.at(-1)
  const sendId = added !== previous && added?.role === 'user' ? added.send_id : undefined
  nativeHaptic('send')
  composerDictation.clearCorrections()
  // Sending implies following the reply: jump to the bottom even if the
  // user had scrolled up, so their bubble and the response are in view.
  // Double nextTick + rAF: the user bubble and streaming row render after
  // the first paint, so one-shot scroll can land above the true bottom.
  nextTick(() => {
    scrollToBottom()
    autoResize()
    nextTick(() => {
      scrollToBottom()
      if (lift && sendId && props.chatId === chatId) {
        const bubble = messagesEl.value?.querySelector<HTMLElement>(`[data-send-id="${CSS.escape(sendId)}"]`)
        if (bubble) playSendLift(lift, bubble)
      }
      requestAnimationFrame(() => scrollToBottom())
    })
  })
  return true
}



// Retry support: error messages are system bubbles whose content starts
// with "Error:" (set in stores/projects.ts error-event handler). If the
// prior user turn is still in the timeline, we can resend its text plus
// any images it carried — without draining the live composer.
function isErrorMsg(content: string): boolean {
  return typeof content === 'string' && content.startsWith('Error:')
}

// Match the engine's _after_answer_warning on live and stored system rows.
// A generic warning doesn't guarantee that the answer was retained.
const keptReply = /^Warning: ([\w.-]+|the agent) reported an error after the answer had finished streaming\. The answer is kept\.(?: |$)/
// ACP can continue the turn after a failed model change: the set failed or the
// agent does not offer the model. Never offer resend here.
const modelSwitchFailed = /^([\w.-]+) (?:could not set model|does not offer the model '[^\n]*')\.$/
function replyWarningText(content: string): string {
  const id = (modelSwitchFailed.exec(content) ?? keptReply.exec(content))![1]
  if (id === 'the agent') return t('The agent reported an error')
  const name = BUCKET_DEFS.value.find(item => item.key === id)?.label
    ?? (id === 'opencode' ? 'OpenCode' : id[0].toUpperCase() + id.slice(1))
  return t('Error from {provider}').replace('{provider}', () => name)
}
function lastUserBefore(errorIdx: number): { text: string; images: string[] } | null {
  const items = renderItems.value
  for (let k = errorIdx - 1; k >= 0; k--) {
    const it = items[k]
    if (it.kind === 'user') {
      const images = Array.isArray(it.msg.images) ? [...it.msg.images] : []
      return { text: it.msg.content, images }
    }
  }
  return null
}
// A later message (user, assistant, system; a trace is not one) means the chat
// moved on, so resending the failed turn would run it out of order.
function hasLaterItem(errorIdx: number): boolean {
  return renderItems.value.slice(errorIdx + 1).some(it => it.kind !== 'trace')
}
const hasPendingRetry = computed(() => chat.value?.retry?.status === 'pending')
const retryPending = computed(() => hasPendingRetry.value && !view.isStreaming)
// An error with no known fix of its own keeps its diagnosis chat on the retry card.
const retryCoveredFixable = computed(() => {
  const msg = retryCoveredItem.value
  return !!msg && !offersProviderLogin(msg.content) && errorQuickAction(msg.content) === 'fix'
})
// How a verified failure is retried: 'resend' re-sends the original request
// (the failed turn never reached the agent, so there is nothing to continue),
// 'continue' resumes the provider session with "continue".
// 'replay' may repeat work. The explicit Retry button carries an inline warning.
type RecoveryMode = 'resend' | 'continue' | 'replay'
const readyRecovery = ref<{ chatId: string; failureId: string; rowIndex: number; mode: RecoveryMode } | null>(null)
// True while the failure shown is being verified, so a disabled Retry says why.
const recoveryChecking = ref(false)
// The verified failure reached the agent and left no session: there is nothing
// to continue and the request may have run, so it is not re-sent automatically.
const recoverySentWithoutSession = ref(false)
let recoveryReadGeneration = 0
// One string, not an array: a getter returning a fresh array is "changed" on
// every re-run, so each chat-list poll that replaced the chat object re-ran
// these three requests even though nothing they read had moved.
watch(
  () => JSON.stringify([chat.value?.chat_id, chat.value?.failure_id, view.isStreaming,
    renderItems.value.map(it => 'msg' in it ? `${it.kind}:${it.msg.i}:${it.msg.content}` : it.kind).join('|')]),
  async () => {
    const generation = ++recoveryReadGeneration
    readyRecovery.value = null
    recoveryChecking.value = false
    recoverySentWithoutSession.value = false
    const chatId = chat.value?.chat_id
    if (!chatId || view.isStreaming) return
    const index = renderItems.value.findIndex((_it, i) => (isErrorItem(i) || isHandoverItem(i)) && !hasLaterItem(i))
    // A handover keeps the failure it followed: its card then offers the request.
    const handedOver = isHandoverItem(index)
    if (handedOver && !chat.value.failure_id) return
    const item = renderItems.value[index]
    if (!item || !('msg' in item) || typeof item.msg.i !== 'number') return
    const displayed = item.msg
    const rowIndex = item.msg.i
    recoveryChecking.value = true
    try {
      const path = `/api/chats/${encodeURIComponent(chatId)}`
      const before = await api.get<ChatInfo>(path)
      const history = readHistory(await api.get<HistoryPage | ChatEvent[]>(`${path}/messages?limit=50`))
      const rows = Array.isArray(history) ? history : [...history.rows]
      if (!Array.isArray(history)) {
        let page = history
        let offset = 0
        while (!handedOver && !rows.some(row => row.role === 'user') && page.hasMore) {
          if (typeof page.nextOffset !== 'number' || page.nextOffset <= offset) return
          offset = page.nextOffset
          const older = readHistory(await api.get<HistoryPage>(`${path}/messages?offset=${offset}&limit=50`))
          if (Array.isArray(older)) return
          page = older
          if (page.total !== history.total) return
          rows.unshift(...page.rows)
        }
      }
      const after = await api.get<ChatInfo>(path)
      if (generation === recoveryReadGeneration && after.failure_id && before.failure_id === after.failure_id
          && chat.value?.failure_id === after.failure_id && !after.session_id
          && !after.resend_eligible && !after.replay_eligible && !after.recovery_eligible && after.retry?.status !== 'pending') {
        recoverySentWithoutSession.value = true
      }
      const last = [...rows].reverse().find(row => !row.tool_name && ['user', 'assistant', 'system'].includes(row.role))
      const lastUser = [...rows].reverse().find(row => row.role === 'user')
      if (generation !== recoveryReadGeneration || chat.value?.chat_id !== chatId || view.isStreaming
          || !before.failure_id || before.failure_id !== after.failure_id || chat.value.failure_id !== after.failure_id
          || !(after.resend_eligible || after.replay_eligible || after.recovery_eligible)
          || before.user_turn_count !== after.user_turn_count || typeof after.user_turn_count !== 'number'
          || (!handedOver && lastUser?.turn_index !== after.user_turn_count - 1)
          || (handedOver && !after.resend_eligible && !after.replay_eligible)
          || !last || last.i !== displayed.i || last.content.trim() !== displayed.content.trim()
          || !(handedOver ? last.origin === 'handover' : last.is_error || (last.role === 'system' && isErrorMsg(last.content)))) return
      const mode = after.replay_eligible ? 'replay' : after.resend_eligible ? 'resend' : 'continue'
      readyRecovery.value = { chatId, failureId: after.failure_id, rowIndex, mode }
    } catch {
      // A failed or lagging read cannot establish which failure is displayed.
    } finally {
      if (generation === recoveryReadGeneration) recoveryChecking.value = false
    }
  }, { immediate: true },
)
function recoveryForError(errorIdx: number) {
  const item = renderItems.value[errorIdx]
  const ready = readyRecovery.value
  return ready && !store.recoveryOutcomeStorageUnavailable && !store.unknownRecoveryOutcomes[ready.chatId] && item && 'msg' in item && item.msg.i === ready.rowIndex && !hasLaterItem(errorIdx)
    ? ready : null
}
// The error row a pending retry replaces: the last item of the chat, when it
// is a failed turn whose message is the retry's own reason. The retry card
// then carries that failure, so the plain error card is not drawn beside it.
// A retry whose reason differs from the transcript error (or any later item)
// leaves both cards, and a stopped or exhausted retry brings the error card back.
const retryCoveredIdx = computed(() => {
  const reason = chat.value?.retry?.last_error
  if (!retryPending.value || !reason) return -1
  const items = renderItems.value
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k]
    if (it.kind === 'trace') continue
    const failed = (it.kind === 'assistant' && it.msg.is_error) || (it.kind === 'system' && isErrorMsg(it.msg.content))
    if (!failed) return -1
    return sameErrorMessage(it.msg.content, reason) ? k : -1
  }
  return -1
})
const retryCoveredItem = computed(() => {
  const it = retryCoveredIdx.value >= 0 ? renderItems.value[retryCoveredIdx.value] : undefined
  return it && 'msg' in it ? it.msg : undefined
})
const retryCoveredTimestamp = computed(() => retryCoveredItem.value?.timestamp)
// The card reads as the failure it replaced, including "Retry failed" for a retried turn.
const retryNotice = computed(() => {
  const msg = retryCoveredItem.value
  if (msg) return errorNoticePrompt(msg.content, retryFailedFrom(retryCoveredIdx.value))
  return retryScheduledNotice(chat.value?.retry?.last_error || '')
})
// When the retry ends (stopped or exhausted) its card, and the focus on it,
// goes away: land on the first action of the error card that comes back, or
// the composer when it has none. A retry that fired leaves focus alone.
let stopFocusPending = false
watch(
  () => [retryCoveredIdx.value, hasPendingRetry.value] as const,
  async ([idx, pending], [prevIdx]) => {
    if (prevIdx < 0 || idx >= 0 || pending || view.isStreaming) return
    // Only a stop the reader confirmed moves focus: the dialog has already
    // handed it back to a button that is gone. A retry that cleared on its own
    // leaves focus where it is.
    const wanted = stopFocusPending
    stopFocusPending = false
    if (!wanted) return
    await nextTick()
    // This panel's rows only: a split pane renders its own rows with the same indexes.
    const row = messagesEl.value?.querySelector<HTMLElement>(`[data-msg-index="${prevIdx}"]`)
    const target = row?.querySelector<HTMLElement>('.error-actions button:not(:disabled)')
      ?? row?.querySelector<HTMLElement>('.injected-card-toggle')
    if (target) target.focus()
    else focusComposer()
  },
  { flush: 'pre' },
)
async function checkUnknownRecovery() {
  const chatId = chat.value.chat_id
  try {
    const status = await store.checkRecoveryStatus(chatId)
    store.pushToast({ chat_id: chatId, title: t('Recovery status'), body: t('Status: {status}; mode: {mode}; state: {state}. Refresh and reconcile the chat before taking further action.')
      .replace(/\{(status|mode|state)\}/g, (_, key) => String(key === 'state' ? status.recovery_state || t('not reported') : status[key as 'status' | 'mode'])) })
  } catch (e) {
    errorToast(store, t => [t('Recovery status unavailable'), `${t('Do not retry yet. Refresh and reconcile the chat.')} ${errorMessage(e)}`], { source: { chatId } })
  }
}
async function acknowledgeUnknownRecovery() {
  const chatId = chat.value.chat_id
  if (!await askConfirm(t('Check the chat history and recovery status first. A continuation may already have run. Clear this warning only after reconciling its effects.'), {
    title: t('Clear recovery warning?'), confirmLabel: t('I checked the chat'),
  })) return
  if (chat.value?.chat_id !== chatId) return
  try {
    await store.acknowledgeRecoveryReconciled(chatId)
    store.pushToast({ chat_id: chatId, title: t('Recovery warning cleared'), body: t('Refresh the chat to verify the current failure before continuing.') })
  } catch (e) {
    errorToast(store, t => [t('Recovery is not reconciled'), errorMessage(e)], { source: { chatId } })
  }
}
// The next row that is not a trace, or -1.
function nextNonTraceIdx(idx: number): number {
  const items = renderItems.value
  for (let k = idx + 1; k < items.length; k++) if (items[k].kind !== 'trace') return k
  return -1
}
function isErrorItem(k: number): boolean {
  const it = renderItems.value[k]
  return Boolean(it) && ((it.kind === 'assistant' && Boolean(it.msg.is_error))
    || (it.kind === 'system' && isErrorMsg(it.msg.content)))
}
function isHandoverItem(k: number): boolean {
  const it = renderItems.value[k]
  return Boolean(it) && it.kind === 'system' && injectedPrompts.value.get(it.msg)?.kind === 'handover'
}
// A retry-origin turn whose next row is an error: the retry failed again.
function retryFailedAgain(idx: number): boolean {
  const it = renderItems.value[idx]
  if (!it || it.kind !== 'user' || injectedPrompts.value.get(it.msg)?.kind !== 'retry') return false
  const next = nextNonTraceIdx(idx)
  return next !== -1 && isErrorItem(next)
}
// The error row at `idx` follows a retry-origin turn.
function retryFailedFrom(errorIdx: number): boolean {
  const items = renderItems.value
  for (let k = errorIdx - 1; k >= 0; k--) {
    if (items[k].kind === 'trace') continue
    return retryFailedAgain(k)
  }
  return false
}
// Whether the notice's actions slot has anything to draw. The same
// conditions the template uses for each button and the sign-in hint.
function errorHasActions(errorIdx: number, content: string): boolean {
  const canRetry = !hasPendingRetry.value && Boolean(lastUserBefore(errorIdx)) && !hasLaterItem(errorIdx)
  const signIn = isProviderAuthError(content) && canRetry && !chat.value.archived
  return canRetry || errorBubbleAction(errorIdx, content) !== null || signIn
}
// Why the error card's Retry cannot run now, or '' when it can. Shown under the
// card and as the button's title, so a disabled Retry is never a silent no-op.
function retryBlockedReason(errorIdx: number): string {
  if (view.isStreaming) return t('Retry is available when the current turn ends.')
  if (retrySubmitting.value || store.recoveryInFlight.has(chat.value.chat_id)) return t('Retry in progress…')
  if (recoveryForError(errorIdx)) return ''
  if (recoveryChecking.value) return t('Checking this failure before Retry is offered…')
  if (recoverySentWithoutSession.value) {
    return t('The request reached the agent and may have run, and no session is left to continue, so it cannot be resent automatically. Send a new message to try again.')
  }
  return t('Retry is unavailable: this failure and its history could not be verified. Refresh the chat to check again.')
}
// What the error card's Retry will send, for the line under the card.
function retryNote(errorIdx: number): string {
  const ready = recoveryForError(errorIdx)
  if (!ready) return retryBlockedReason(errorIdx)
  if (ready.mode === 'replay') return t('The session ended. Retrying the original request may repeat work.')
  return ready.mode === 'resend'
    ? t('The request never reached the agent. Retry sends the original request again.')
    : t('Retry sends “continue”, not the original request. The provider may no longer have the session.')
}
async function sendRecovery(ready: { chatId: string; failureId: string; mode: RecoveryMode }, explicitRetry = false) {
  if (ready.mode === 'continue') return store.continueRecovery(ready.chatId, ready.failureId, true)
  if (ready.mode === 'replay') {
    if (!explicitRetry && !await askConfirm(t('The original request will run in a new session. Any actions already taken could happen twice.'), {
      title: t('Retry the original request?'), confirmLabel: t('Retry request'),
    })) return
    if (chat.value?.chat_id !== ready.chatId || chat.value.failure_id !== ready.failureId
        || chat.value.archived || view.isStreaming || hasPendingRetry.value
        || readyRecovery.value?.failureId !== ready.failureId || readyRecovery.value.mode !== 'replay') return
  }
  await store.resendFailedTurn(ready.chatId, ready.failureId, ready.mode === 'replay')
}
const retrySubmitting = ref(false)
async function retryFromError(errorIdx: number) {
  const ready = recoveryForError(errorIdx)
  if (!ready || chat.value.archived || hasPendingRetry.value || view.isStreaming
      || retrySubmitting.value || store.recoveryInFlight.has(ready.chatId)) return
  retrySubmitting.value = true
  try {
    await sendRecovery(ready, !isHandoverItem(errorIdx))
  } catch (e) {
    errorToast(store, t => [ready.mode === 'continue' ? t('Could not continue') : t('Could not retry'), store.unknownRecoveryOutcomes[ready.chatId]
      ? t('The outcome is unknown. Check recovery status and reconcile the chat; do not retry yet.')
      : `${t('The failure may have changed or another retry is pending. Inspect the saved schedule.')} ${errorMessage(e)}`], { source: { chatId: ready.chatId } })
  } finally {
    retrySubmitting.value = false
  }
}
// Runs the failed request on the agent the chat was handed to; a double tap sends it once.
const handoverContinuing = ref(false)
async function continueAfterHandover(idx: number) {
  if (handoverContinuing.value) return
  handoverContinuing.value = true
  try {
    await retryFromError(idx)
  } finally {
    handoverContinuing.value = false
  }
}

// A known error gets its own fix instead of a diagnosis chat: a usage limit
// retries hourly until it resets (nothing while a retry is armed, the retry
// card owns it), a missing or unsuitable model opens the model picker, and a
// signed-out provider gets the sign-in steps under the notice. When that fix
// cannot run here (archived chat, no prior turn to resend), the notice falls
// back to the "Fix this error" chat rather than offering nothing. A later
// message supersedes the resend actions; "Fix this error" stays.
function errorBubbleAction(errorIdx: number, content: string): 'retry-hourly' | 'switch-model' | 'fix' | 'sign-in' | null {
  if (offersProviderLogin(content)) {
    if (hasPendingRetry.value) return null
    if (chat.value.archived) return 'fix'
    return hasLaterItem(errorIdx) ? null : 'sign-in'
  }
  const action = errorQuickAction(content)
  if (action === 'fix') return 'fix'
  if (hasPendingRetry.value) return null
  if (chat.value.archived) return 'fix'
  if (hasLaterItem(errorIdx)) return null
  if (action === 'switch-model') return 'switch-model'
  if (!lastUserBefore(errorIdx)) return 'fix'
  if (action === 'sign-in') return null
  // Hourly recovery sends "continue"; a request that never reached the agent
  // has nothing to continue, so its Retry is the only resend.
  const recovery = recoveryForError(errorIdx)
  if (recovery && recovery.mode !== 'continue') return null
  return 'retry-hourly'
}

// ACP can also report an auth failure on timeout. Offer login without
// asserting that the session expired or using any error text as shell input.
function offersProviderLogin(content: string): boolean {
  return ['claude', 'opencode', 'codex', 'agy'].includes(chat.value.provider)
    && (isProviderAuthError(content) || /\bprovider authentication failed\b|\(provider: [^()]*, action: sign in again\)\s*$/i.test(content))
}

// Arm the chat's hourly deferred retry with the turn that hit the limit.
async function retryHourlyFromError(errorIdx: number) {
  const ready = recoveryForError(errorIdx)
  if (ready?.mode !== 'continue' || chat.value.archived || hasPendingRetry.value) return
  try {
    await store.continueRecovery(ready.chatId, ready.failureId, false)
  } catch (e) {
    errorToast(store, t => [t('Could not schedule the retry'), store.unknownRecoveryOutcomes[ready.chatId]
      ? t('The outcome is unknown. Check recovery status and reconcile the chat; do not retry yet.')
      : `${t('The failure may have changed or another retry is pending. Inspect the saved schedule.')} ${errorMessage(e)}`], { source: { chatId: ready.chatId } })
  }
}

// Open a fresh chat in the General project seeded with this error + the last
// user turn, asking the agent to diagnose and fix it (or file a GitHub issue
// if the bug is in Ciaobot itself).
async function openFixChat(errorIdx: number) {
  const it = renderItems.value[errorIdx]
  const errorText = it && 'msg' in it ? it.msg.content : ''
  const prior = lastUserBefore(errorIdx)
  const context = prior ? prior.text : undefined
  try {
    await store.fixError({ errorText, context, chatId: props.chatId })
  } catch (e) {
    errorToast(store, t => [t('Could not open fix chat'), `${(e as Error)?.message || e}`])
  }
}

async function tryRetryNow() {
  if (!chat.value || view.isStreaming) return
  const chatId = chat.value.chat_id
  if (store.recoveryOutcomeStorageUnavailable || store.unknownRecoveryOutcomes[chatId]) {
    errorToast(store, t => [t('Recovery outcome unknown'), t('Check recovery status and reconcile the chat; do not retry yet.')], { source: { chatId } })
    return
  }
  const ready = readyRecovery.value
  if (chat.value.retry?.mode === 'continue_recovery') {
    if (!ready || ready.chatId !== chatId) {
      errorToast(store, t => [t('Cannot continue yet'), t('Refresh the chat to verify the current failure.')], { source: { chatId } })
      return
    }
    try { await store.continueRecovery(chatId, ready.failureId, true) }
    catch (e) { errorToast(store, t => [t('Could not continue'), errorMessage(e)], { source: { chatId } }) }
    return
  }
  const scheduleId = chat.value.retry?.schedule_id
  if (!scheduleId) {
    errorToast(store, t => [t('Cannot run scheduled prompt'), t('The saved schedule cannot be verified safely.')], { source: { chatId } })
    return
  }
  if (!await askConfirm(t('This repeats the saved prompt and may repeat actions already performed.'), {
    title: t('Run scheduled prompt?'), confirmLabel: t('Run scheduled prompt'),
  })) return
  if (chat.value?.chat_id !== chatId) return
  try { await store.tryChatRetryNow(chatId, scheduleId) }
  catch (e) { errorToast(store, t => [t('Could not run scheduled prompt'), `${t('The schedule may have changed. Inspect it before trying again.')} ${errorMessage(e)}`], { source: { chatId, scheduleId } }) }
}

async function stopRetry() {
  if (!chat.value) return
  if (chat.value.retry?.mode !== 'continue_recovery') {
    const chatId = chat.value.chat_id
    const scheduleId = chat.value.retry?.schedule_id
    if (!scheduleId) {
      errorToast(store, t => [t('Cannot stop scheduled prompt'), t('The saved schedule cannot be verified safely.')], { source: { chatId } })
      return
    }
    if (!await askConfirm(t('Stop this scheduled prompt? A replacement schedule will not be stopped.'), {
      title: t('Stop scheduled prompt?'), confirmLabel: t('Stop trying'),
    })) return
    if (chat.value?.chat_id !== chatId) return
    stopFocusPending = true
    try { await store.stopChatRetry(chatId, scheduleId) }
    catch (e) { stopFocusPending = false; errorToast(store, t => [t('Could not stop scheduled prompt'), `${t('The schedule may have changed. Inspect it before trying again.')} ${errorMessage(e)}`], { source: { chatId, scheduleId } }) }
    return
  }
  await stopObservedRecovery()
}

async function stopObservedRecovery() {
  const chatId = chat.value.chat_id
  try {
    const status = await store.checkRecoveryStatus(chatId)
    if (chat.value?.chat_id !== chatId || status.status !== 'pending' || status.mode !== 'continue_recovery' || !status.recovery_id) {
      throw new Error('The saved recovery changed. Refresh the chat before stopping it.')
    }
    const recoveryId = status.recovery_id
    if (!await askConfirm(t('Stop the currently observed continuation schedule? An in-flight or replaced recovery cannot be stopped here.'), {
      title: t('Stop continuation?'), confirmLabel: t('Stop trying'),
    })) return
    if (chat.value?.chat_id === chatId) {
      stopFocusPending = true
      try { await store.stopRecovery(chatId, recoveryId) } catch (e) { stopFocusPending = false; throw e }
    }
  } catch (e) {
    errorToast(store, t => [t('Could not stop continuation'), t(errorMessage(e))], { source: { chatId } })
  }
}

// Open the picker for a recovery: the retry card's "Continue with..." or the
// error bubble's "Switch model". The chat and the error bubble are captured
// now, so the retry lands on the turn that failed even if the screen moves
// while the picker is open.
function openRecoveryPicker(errorIdx: number | null) {
  if (!chat.value || chat.value.archived) return
  if (errorIdx !== null && hasPendingRetry.value) return
  if (view.isStreaming) return
  const ready = errorIdx === null ? readyRecovery.value : recoveryForError(errorIdx)
  if (!ready || ready.chatId !== chat.value.chat_id) return
  recoveryContext.value = { chatId: ready.chatId, failureId: ready.failureId, errorIdx, mode: ready.mode }
  pickerMode.value = 'recovery'
  stagedThinkingLevel.value = null
  showModelPicker.value = true
}

async function startEditTitle() {
  titleValue.value = chat.value.title
  editingTitle.value = true
  await nextTick()
  titleInputEl.value?.focus()
  titleInputEl.value?.select()
}
function cancelEditTitle() { titleValue.value = chat.value.title; editingTitle.value = false }
const titleDictation = ref<InstanceType<typeof DictationField>>()
let finishingTitle = false
async function saveTitle() {
  if (finishingTitle || !editingTitle.value) return
  const field = titleDictation.value
  if (field) {
    finishingTitle = true
    const ready = await field.finish()
    finishingTitle = false
    if (!ready || !editingTitle.value || field !== titleDictation.value) return
  }
  await renameChat(titleValue.value)
  editingTitle.value = false
}

async function renameChat(value: string) {
  const title = value.trim()
  if (title && chat.value && title !== chat.value.title) {
    await store.renameChat(chat.value.chat_id, title)
  }
}
// A picker already open when the fold hides its chip closes with it.
watch(() => questionCardVisible.value, visible => { if (visible && modelChipFolded()) showModelPicker.value = false })

/** The short-pane fold (#2774) hides the composer's model chip while a
 *  question card is open; the picker would open with no visible trigger. */
const SHORT_PANE_QUERY = '(max-height: 500px)'
function modelChipFolded(): boolean {
  return questionCardVisible.value && typeof window.matchMedia === 'function' && window.matchMedia(SHORT_PANE_QUERY).matches
}

function toggleModelPicker() {
  if (showModelPicker.value) {
    showModelPicker.value = false
    return
  }
  if (modelChipFolded()) return
  // The composer's chip is selection-only: a pick there changes the model
  // and never retries.
  pickerMode.value = 'normal'
  recoveryContext.value = null
  stagedThinkingLevel.value = null
  showModelPicker.value = true
}

async function selectPermissionMode(mode: BridgeMode) {
  const chatId = chat.value?.chat_id
  if (!chatId || !isBridgeMode(mode) || chat.value.mode === mode || modeWritePending.value) return
  try {
    await store.updateChat(chatId, { mode })
  } catch (e) {
    errorToast(
      store,
      t => [t('Could not change permission mode'), `${errorMessage(e)} ${t('The server may have saved it. Reopen the chat to check.')}`],
      { source: { chatId } },
    )
  }
}

function tierAlias(model: string): TierAlias | null {
  const normalized = model.trim().toLowerCase()
  return normalized === 'haiku' || normalized === 'sonnet' || normalized === 'opus' || normalized === 'fable'
    ? normalized
    : null
}

function canonicalTier(model: string): string {
  const alias = tierAlias(model)
  if (alias) return alias
  return model
}

function bucketLabel(bucket: BucketKey): string {
  return BUCKET_DEFS.value.find((def) => def.key === bucket)?.label || bucket
}

// Which provider owns a model id. Membership in a provider's catalog is
// authoritative; the `provider/model` shape is the fallback for an opencode id
// the catalog has not reported yet.
function bucketForSelectedModel(model: string): BucketKey {
  const response = modelsResponse.value
  const owner = (response?.providers ?? []).find(item => response?.provider_models?.[item.id]?.includes(model))
  if (owner) return owner.id
  if (model.includes('/')) return 'opencode'
  return 'claude'
}


// Put the chosen model on the chat. A provider change is a handover, and the
// handover keeps the chat's own thinking level: the staged one belongs to
// the retry, so it goes on top. Returns false when the change did not
// happen, so nothing is retried after a failure.
async function applyModelChoice(
  chatId: string,
  updates: { provider: ProviderKey; model: string; thinking_level?: string },
  handover: boolean,
  staged: string | null,
): Promise<boolean> {
  try {
    if (handover) {
      // The handover route reads only the provider and model; the thinking
      // level is applied by the PATCH below, so it is not sent here.
      await store.handoverChat(chatId, { provider: updates.provider, model: updates.model })
      if (staged !== null) {
        // The handover keeps the chat's own thinking level; the staged one
        // belongs to the retry, so it goes on top. Best effort: the handover
        // itself already happened.
        try {
          await store.updateChat(chatId, { thinking_level: updates.thinking_level ?? '' })
        } catch (e) {
          errorToast(store, t => [t('Could not apply the thinking level'), errorMessage(e)], { source: { chatId } })
        }
      }
    } else {
      await store.updateChat(chatId, updates)
    }
    return true
  } catch (e) {
    errorToast(store, t => [t('Could not switch model'), errorMessage(e)], { source: { chatId } })
    return false
  }
}

// The second half of a recovery: the failed turn runs again on the model the
// user just picked. A deferred retry resumes the engine's own schedule; an
// error bubble resends the turn it failed on, with that turn's images.
async function runRecovery(recovery: RecoveryContext) {
  // The user may have moved to another chat while the picker was open: the
  // retry belongs to the chat it was captured in.
  if (chat.value?.chat_id !== recovery.chatId) return
  await sendRecovery(recovery)
}

async function selectModel(value: string | string[], sectionKey = '') {
  if (pickerMode.value === 'normal' && modeWritePending.value) return
  const intentChatId = chat.value?.chat_id
  const intentGeneration = pickerGeneration
  // One pick at a time: a second click while the first is still applying
  // must not start a second turn.
  if (modelSelectBusy.value) return
  const model = Array.isArray(value) ? value[0] : value
  if (!model || !chat.value) {
    showModelPicker.value = false
    return
  }
  // Capture the intent before the first await: the picker closes itself on a
  // pick (which drops the recovery) and a confirmation dialog can sit over a
  // chat that changes.
  const recovery = pickerMode.value === 'recovery' ? recoveryContext.value : null
  if (recovery?.errorIdx != null && hasPendingRetry.value) {
    showModelPicker.value = false
    return
  }
  const chatId = chat.value.chat_id
  // Picking from a provider's section is an explicit handover to that provider,
  // never a tier change on whichever provider is active. To change tier while
  // staying on a provider, pick that provider's own model instead.
  const sectionProvider = sectionKey ? providerForModelSection(sectionKey) : ''
  const targetBucket = BUCKET_DEFS.value.some(def => def.key === sectionProvider)
    ? sectionProvider
    : bucketForSelectedModel(model)
  const currentEntry = canonicalTier(chat.value.model)
  // The row a `default` chat shows as current is the same choice, not a pin.
  const shownEntry = canonicalTier(displayedModel(modelsResponse.value, activeBucket.value, activeModelId.value || ''))
  const sameModelAndRoute = (canonicalTier(model) === currentEntry || canonicalTier(model) === shownEntry)
    && targetBucket === activeBucket.value
  if (sameModelAndRoute && !recovery) {
    // The composer's picker is selection-only: the model already in use is a
    // no-op. In a recovery the same model still retries.
    showModelPicker.value = false
    return
  }
  // A handover is needed exactly when the provider changes: each runs its own
  // CLI with its own session, so the new one has never seen this chat.
  const targetRoute = targetBucket
  const currentRoute = activeBucket.value
  if (recovery && targetRoute !== currentRoute) {
    showModelPicker.value = false
    errorToast(store, t => [t('Cannot continue with another provider'), t('The original provider session is required to continue this failure.')], { source: { chatId } })
    return
  }
  const updates: {
    provider: ProviderKey
    model: string
    thinking_level?: string
  } = {
    provider: targetBucket,
    model,
  }
  const targetLevels = modelsResponse.value?.model_reasoning_levels?.[model]
  // A recovery's staged level belongs to the model the user is about to pick:
  // when the catalog says that model cannot do it, the retry falls back to
  // the provider default.
  const staged = recovery ? stagedThinkingLevel.value : null
  if (recovery && (recovery.chatId !== chatId || chat.value.failure_id !== recovery.failureId)) {
    showModelPicker.value = false
    errorToast(store, t => [t('Cannot continue this failure'), t('The failure has changed. Refresh the chat before continuing.')], { source: { chatId } })
    return
  }
  if (recovery && (!sameModelAndRoute || staged !== null)) {
    showModelPicker.value = false
    errorToast(store, t => [t('Cannot change model during recovery'), t('Model and thinking changes cannot yet be guarded against a newer turn. Choose the current model to continue.')], { source: { chatId } })
    return
  }
  if (staged !== null) {
    const providerLevels = modelsResponse.value?.thinking_levels?.[updates.provider]
    const allowed = targetLevels?.length ? targetLevels : providerLevels
    updates.thinking_level = (allowed?.length && staged && !allowed.includes(staged)) ? '' : staged
  } else if (
    chat.value.thinking_level
    && targetLevels
    && !targetLevels.includes(chat.value.thinking_level)
  ) {
    updates.thinking_level = ''
  }
  modelSelectBusy.value = true
  try {
    // A recovery that keeps the model already in use and staged no thinking
    // level has nothing to apply: only the retry is left to do.
    if (!sameModelAndRoute || staged !== null) {
      if (bucketLocked.value && targetRoute !== currentRoute) {
        const ok = await askConfirm(
          t('Hand over this chat to {provider} / {model}? The same visible chat will continue with a fresh provider session.')
            .replace(/\{(provider|model)\}/g, (_, key) => key === 'model' ? model : bucketLabel(targetBucket)),
          {
            title: t('Hand over chat'),
            confirmLabel: t('Hand over'),
          },
        )
        // A cancelled handover changes no model and retries nothing.
        if (!ok) return
        // The user answered a dialog: the chat may have moved under it.
        if (chat.value?.chat_id !== chatId) return
        if (recovery?.errorIdx != null && hasPendingRetry.value) return
        const applied = await applyModelChoice(chatId, updates, true, staged)
        if (!applied) return
      } else {
        const applied = await applyModelChoice(chatId, updates, false, staged)
        if (!applied) return
      }
    }
    // The model is in place. Only a recovery retries: the composer's picker
    // never does, not even with a deferred retry waiting.
    if (recovery) {
      try {
        await runRecovery(recovery)
      } catch (e) {
        errorToast(store, t => [t('Could not retry the failed turn'), errorMessage(e)], { source: { chatId } })
      }
    }
  } finally {
    modelSelectBusy.value = false
    if (chat.value?.chat_id === intentChatId && pickerGeneration === intentGeneration) {
      showModelPicker.value = false
    }
  }
}

async function selectThinking(level: string) {
  const intentChatId = chat.value?.chat_id
  const intentGeneration = pickerGeneration
  if (pickerMode.value === 'recovery') {
    // A recovery stages the level for the retry: the model that is about to
    // be picked may not support it, and the picker stays open until then.
    stagedThinkingLevel.value = level
    return
  }
  if (modeWritePending.value) return
  // '' = provider default. Safe mid-chat: it never invalidates the
  // provider session, so no handover is involved.
  try {
    await store.updateChat(chat.value.chat_id, { thinking_level: level })
    if (chat.value?.chat_id === intentChatId && pickerGeneration === intentGeneration) {
      showModelPicker.value = false
    }
  } catch (e) {
    errorToast(store, t => [t('Could not change the thinking level'), errorMessage(e)], { source: { chatId: intentChatId } })
  }
}

/* Refresh available models on open and clear picker-specific state on close. */
watch(showModelPicker, (open) => {
  if (!open) {
    // A capability-card "Open picker" filtered the sections; drop the filter
    // so the next normal open shows the full list again.
    capabilityPickerSection.value = ''
    // The picker closed: the recovery is over and its staged thinking level
    // goes with it.
    resetPickerState()
    return
  }
  // Refetched on every open, not only on mount: a provider whose catalog was
  // still loading when the chat opened would otherwise stay missing from the
  // picker until the chat is reopened. The server caches the list.
  void loadModels()
})

/** The task note's Mark done already asked, and said the chat would be archived. */
async function archiveAfterTaskDone() {
  if (!chat.value || chat.value.archived) return
  try {
    await store.archiveChat(chat.value.chat_id)
  } catch {
    return
  }
  emit('close')
}

const { archiveChatWithTaskCheck } = useArchiveChat()
async function doArchive() {
  const target = chat.value
  if (!target || target.archived || store.isArchiving(target.chat_id)) return
  // With the title rail on, archiving moves to the next chat in its order (the
  // previous one at the end), sliding in like a swipe, rather than going Home.
  const next = titleRailOn.value && !props.beside ? (titleRail.neighbours.value.next ?? titleRail.neighbours.value.previous) : null
  if (next) markChatRailArrival(next === titleRail.neighbours.value.next ? 1 : -1)
  try {
    if (!await archiveChatWithTaskCheck(target, { next: next ?? undefined })) { if (next) markChatRailArrival(0); return }
  } catch {
    // archiveChat already reconnected the sockets and raised an error toast.
    // Keep the pane open so the still-live chat stays reachable.
    return
  }
  // Notify ChatLayout so it closes the chat pane, unless the next chat took its place.
  if (!next && props.chatId === target.chat_id) emit('close')
}

const taskSignals = useTaskSignalsStore()

// Other origins can open this section without needing the task completion form.
const taskOriginShown = computed(() => taskSignals.isTaskChat(chat.value))
const originShown = computed(() =>
  chatSchedules.value.length > 0 || !!memoryPassOrigin.value || !!chat.value.unsure_discussion || taskOriginShown.value,
)

/**
 * The task this archived chat's attempt still holds, settled because the chat
 * was archived. Continuing it as a plain chat would lose the task: the new chat
 * carries no delegation, so its report is refused and the card stays stuck. The
 * board's own way on is a retry, which starts a new attempt in a new chat that
 * is handed what this one did.
 */
const heldSettledTask = computed(() => {
  const current = chat.value
  if (!current || current.helper?.kind !== 'task_delegation') return null
  const task = taskSignals.taskForChat(current)
  if (!task || task.status === 'done' || !task.attempt_id) return null
  if (!taskSignals.chatHoldsTask(current, task)) return null
  return isLiveAttemptState(task.attempt_state) ? null : task
})

async function continueChat() {
  if (!chat.value) return
  const chatId = chat.value.chat_id
  const task = heldSettledTask.value
  isContinuing.value = true
  try {
    if (task) {
      const answer = await api.post<TaskAttemptActionResponse>(
        `/api/tasks/${encodeURIComponent(task.id)}/attempt/${encodeURIComponent(task.attempt_id)}/retry`,
        { workspace: taskSignals.loadedWorkspace },
      )
      void taskSignals.reload(taskSignals.loadedWorkspace)
      const next = answer?.attempt?.chat_id || answer?.chat_id
      if (next) await store.switchChat(next)
      return
    }
    await store.continueArchivedChat(chatId)
  } catch (e) {
    console.error('Failed to continue archived chat:', e)
    errorToast(store, t => [t('Could not continue chat'), errorMessage(e)], {
      source: task ? { chatId, taskId: task.id, attemptId: task.attempt_id || undefined } : { chatId },
    })
  } finally {
    isContinuing.value = false
  }
}

// The archive shortcut mirrors the header archive button, including its confirm
// dialog. ChatLayout decides whether it applies while a text field is focused.
function archiveActiveChat() {
  if (!chat.value || chat.value.archived) return
  void doArchive()
}

// Expose app-level shortcuts to the layout, which owns the global keydown.
const voiceActions = computed(() => {
  if (!voiceState.active || !inputEl.value || !showVoiceButtons.value || voiceState.loading
    || voice.open || voice.micBusy || composerActionBlocked.value) return
  return {
    dictate: startDictation,
    voice: showStartVoiceMenu.value ? () => voice.start() : undefined,
  }
})

const forkLatest = computed(() => {
  if (!voiceState.active || chat.value?.archived || forkLoadingKey.value || view.messageHistoryLoading
    || view.isStreaming || voice.open || voiceModeBlocked.value) return
  const items = renderItems.value
  const last = items.at(-1)
  if (last?.kind !== 'assistant' || last.msg.is_error || last.msg.background_progress
    || !last.msg.content?.trim() || !view.activeMessages.some(message => message.role === 'user')) return
  return () => forkConversation(last.msg, `assistant-${items.length - 1}`)
})

defineExpose({
  voiceActions, forkLatest,
  openTerminal, openWorkspaceFolder, showDetails, confirmDictationExit, toggleModelPicker,
  archiveActiveChat, handleQuestionShortcut, handlePermissionShortcut, handleChoiceShortcut, handleSendShortcut,
  selectAdjacentChat, openRecentChats, focusComposer, renameChat, permissionModes,
  selectPermissionMode, pickerModelSections, selectModel,
})

// Keep the focused draft or question field visible after layout changes.
let composerFrame = 0
function keepFocusedComposerVisible() { scheduleFocusedVisibility(false) }
function keepFocusedFieldVisible() { scheduleFocusedVisibility(true) }
function scheduleFocusedVisibility(includeQuestionField: boolean) {
  cancelAnimationFrame(composerFrame)
  composerFrame = requestAnimationFrame(() => {
    const column = chatColumnEl.value, active = document.activeElement
    if (!column?.isConnected || !(active instanceof HTMLElement) || !active.isConnected) return
    const isComposer = active === inputEl.value
    const body = includeQuestionField && !isComposer && active.matches('.question-other') ? active.closest<HTMLElement>('.question-form-body') : null
    if (!isComposer && !body) return
    const viewport = window.visualViewport
    const bounds = column.getBoundingClientRect()
    const top = Math.max(bounds.top, viewport?.offsetTop ?? 0)
    const bottom = Math.min(bounds.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight))
    if (body) {
      const visible = body.getBoundingClientRect(), rect = active.getBoundingClientRect()
      const bodyTop = Math.max(visible.top, top), bodyBottom = Math.min(visible.bottom, bottom)
      const delta = rect.bottom > bodyBottom ? rect.bottom - bodyBottom : rect.top < bodyTop ? rect.top - bodyTop : 0
      if (Math.abs(delta) > 1) body.scrollTop += delta
    }
    // Reveal the composer footer too, so a short keyboard viewport can
    // scroll the column instead of compressing the draft and hiding Send.
    const keyboardOpen = document.documentElement.classList.contains('keyboard-open')
    const composerBox = isComposer && keyboardOpen ? active.closest('.input-bar')?.getBoundingClientRect() : undefined
    const rect = composerBox && composerBox.height <= bottom - top
      ? composerBox
      : active.getBoundingClientRect()
    const delta = rect.bottom > bottom ? rect.bottom - bottom : rect.top < top ? rect.top - top : 0
    if (Math.abs(delta) > 1) column.scrollTop += delta
  })
}

onMounted(() => {
  const inputObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(keepFocusedComposerVisible)
  const geometryObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(keepFocusedFieldVisible)
  if (panelEl.value) geometryObserver?.observe(panelEl.value)
  watch(inputEl, (input, previous) => {
    if (previous) { inputObserver?.unobserve(previous); previous.removeEventListener('focus', keepFocusedComposerVisible) }
    if (input) { inputObserver?.observe(input); input.addEventListener('focus', keepFocusedComposerVisible) }
  }, { immediate: true, flush: 'post' })
  watch(() => [questionCardVisible.value, visibleApprovals.value, needsYouActions.value, activeCapabilityQuestions.value, view.currentQueued, dockExpanded.value, slash.visible.value, slash.matches.value.length, showMentionPicker.value, filteredMentions.value.length], keepFocusedComposerVisible, { flush: 'post' })
  const viewport = window.visualViewport
  viewport?.addEventListener('resize', keepFocusedFieldVisible)
  viewport?.addEventListener('scroll', keepFocusedFieldVisible)
  onBeforeUnmount(() => {
    cancelAnimationFrame(composerFrame)
    inputEl.value?.removeEventListener('focus', keepFocusedComposerVisible)
    inputObserver?.disconnect()
    geometryObserver?.disconnect()
    viewport?.removeEventListener('resize', keepFocusedFieldVisible)
    viewport?.removeEventListener('scroll', keepFocusedFieldVisible)
  })
})

watch(() => [showMentionPicker.value, mentionHighlightIdx.value, filteredMentions.value.length], () => {
  if (showMentionPicker.value) revealHighlightedPickerRow(chatColumnEl.value?.querySelector<HTMLElement>('.mention-picker'))
}, { flush: 'post' })

onMounted(() => {
  let observer: ResizeObserver | null = null
  watch(questionCardEl, card => {
    observer?.disconnect()
    if (!card || typeof ResizeObserver === 'undefined') return
    const header = card.querySelector<HTMLElement>('.question-card-header')!
    const actions = card.querySelector<HTMLElement>('.question-card-actions')!
    const measure = () => {
      const css = getComputedStyle(card)
      const chrome = header.getBoundingClientRect().height + actions.getBoundingClientRect().height
      const extra = parseFloat(css.paddingTop) + parseFloat(css.paddingBottom) + parseFloat(css.borderTopWidth) + parseFloat(css.borderBottomWidth) + 2 * parseFloat(css.rowGap)
      const value = `${chrome + extra + 44}px`
      if (card.style.getPropertyValue('--question-min') !== value) card.style.setProperty('--question-min', value)
    }
    observer = new ResizeObserver(measure)
    observer.observe(card, { box: 'border-box' })
    observer.observe(header, { box: 'border-box' })
    observer.observe(actions, { box: 'border-box' })
    measure()
  }, { immediate: true, flush: 'post' })
  onBeforeUnmount(() => observer?.disconnect())
})

</script>

<style scoped>
:global(::highlight(ciao-listen)) {
  background-color: color-mix(in srgb, var(--accent) 28%, transparent);
  color: var(--fg);
}

:global(::highlight(ciao-listen-preview)) {
  background-color: color-mix(in srgb, var(--accent) 15%, transparent);
}

.message-content.listen-target {
  cursor: pointer;
}

.background-activity {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-4);
  align-items: center;
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.4;
}
.background-activity > span {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.chat-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
  min-height: 0;
}

/* ── Page grid for the chat body ─────────────────────────────────────────
   The body is the shared page frame (App.vue --page-*): capped at
   --page-max, centred, with the gutter inside. The left column holds the
   whole conversation (context bar, transcript, dock, composer), so the
   transcript, the composer and the header title share one left edge; the
   rail takes --page-rail on the right when Chat details is shown in place. */
/* The body spans the whole pane. The conversation keeps a reading measure
   (--chat-measure, ~75 characters of body text) centred in the space beside
   the rail, while the scroll box, the rail and the header actions reach the
   pane's edges: a wide window is spent on room around the chat, never on
   lines too long to read. */
.chat-panel {
  --chat-measure: 768px;
  --chat-rail-w: 320px;
  --chat-rail-gap: var(--space-6);
  /* Wide blocks (tables, code) may grow past the measure up to this. */
  --chat-wide: 1120px;
  /* How far the transcript's scroll box reaches past the text column, so focus
     rings are not cut at the column edge. Never more than the page gutter: on a
     phone the gutter is 16px, and a wider reach would hang off the viewport. */
  --chat-bleed: min(22px, var(--page-gutter));
}
.chat-body {
  flex: 1;
  display: flex;
  gap: var(--chat-rail-gap);
  box-sizing: border-box;
  width: 100%;
  min-height: 0;
  padding-inline: calc(var(--page-gutter) + var(--safe-left)) calc(var(--space-4) + var(--safe-right));
}
.chat-panel:not(.chat-panel--rail) .chat-body {
  padding-right: calc(var(--page-gutter) + var(--safe-right));
}
/* Every band of the conversation sits on the same centred measure. */
.chat-column > :not(.chat-with-sidebar):not(.sr-only),
.messages-content {
  box-sizing: border-box;
  width: 100%;
  max-width: var(--chat-measure);
  margin-left: auto;
  margin-right: auto;
}
.messages { container-type: inline-size; }
/* The header title starts where the reading column starts, and its actions
   end over the rail at the pane's right edge. */
.chat-panel :deep(.pane-header) {
  padding-left: max(var(--page-gutter), calc((100% - var(--chat-measure)) / 2));
  padding-right: calc(var(--page-gutter) + var(--safe-right));
}
.chat-panel--rail :deep(.pane-header) {
  padding-left: max(
    var(--page-gutter),
    calc((100% - var(--page-gutter) - var(--space-4) - var(--chat-rail-w) - var(--chat-rail-gap) - var(--chat-measure)) / 2 + var(--page-gutter))
  );
  padding-right: calc(var(--space-4) + var(--safe-right));
}

/* Top right of the chat body, where the rail's heading would be. */
.chat-body { position: relative; }
.work-inspector-trigger {
  position: absolute;
  top: 12px;
  right: calc(var(--page-gutter) + var(--safe-right));
  z-index: 2;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  color: var(--fg2);
  min-width: 34px;
  min-height: 34px;
  padding: 7px;
}
@media (pointer: coarse) {
  .work-inspector-trigger { min-width: var(--touch); min-height: var(--touch); }
}
.work-inspector-trigger:hover { color: var(--fg); border-color: var(--border-strong); }
/* The header's own button rules set `position: relative`, which would let the
   floating trigger's `top` push this one below the header's centre line. */
.work-inspector-trigger--header {
  position: relative;
  top: auto;
  right: auto;
  flex: none;
  /* Borderless like Archive beside it: no tile, the same hover fill. */
  border-color: transparent;
  background: transparent;
  color: var(--fg2);
}
.work-inspector-trigger--header:hover {
  color: var(--fg);
  border-color: transparent;
  background: var(--bg3);
}

.chat-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  /* The pinned-file tile's title bar height (PinnedFilePanel), so both docked
     windows carry the same bar. */
  min-height: 44px;
  margin: -16px -16px 16px;
  padding: 0 12px 0 16px;
  border-bottom: 1px solid var(--border);
}
.chat-rail-head .rail-title { margin-bottom: 0; }
.chat-rail-hide {
  min-width: 34px;
  min-height: 34px;
  padding: 7px;
  color: var(--fg2);
}
.chat-rail--drawer .chat-rail-hide { min-width: var(--touch); min-height: var(--touch); }
@media (pointer: coarse) {
  .chat-rail-hide { min-width: var(--touch); min-height: var(--touch); }
}

.chat-column {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
  /* A box that scrolls on one axis scrolls on both, so nothing inside may be
     wider than this one: the column would pan sideways as a whole, composer
     included. Its padding box therefore holds the transcript's reach
     (--chat-bleed) instead of leaving it to overflow, and the sideways axis is
     closed as well. */
  overflow-x: hidden;
  margin-inline: calc(-1 * var(--chat-bleed));
  padding-inline: var(--chat-bleed);
}
.chat-column > .commands-picker { flex-shrink: 0; max-height: min(240px, 50%); box-sizing: border-box; }

.chat-rail {
  flex: 0 0 var(--chat-rail-w);
  width: var(--chat-rail-w);
  min-width: 0;
  overflow-y: auto;
  /* As tall as its content, not the pane: a short rail is a window resting
     at the top, not an empty column. It scrolls once it would pass the
     bottom. The 16px insets match the composer's gap to the pane edge
     (.input-bar's bottom padding), so rail and composer sit on one line. */
  align-self: flex-start;
  max-height: calc(100% - 32px);
  box-sizing: border-box;
  margin-block: 16px;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg2);
  /* The docked pinned-file tile's shadow (ChatLayout .chat-split-side): the
     two windows are one layer and lift the same way. */
  box-shadow: 0 12px 32px -14px rgb(0 0 0 / 45%);
  font-size: var(--text-sm);
}
:global(:root.theme-light) .chat-rail:not(.chat-rail--drawer) {
  box-shadow: 0 10px 28px -14px rgb(26 26 46 / 28%);
}

/* Chat details' sections: each direct child section is a block with the
   same padding, and one hairline rule separates two blocks (none above the
   first). Rows and headings come from chatDetails.css. */
.chat-rail > .cd-block { padding: 14px 0 12px; }
.chat-rail > .cd-block + .cd-block { border-top: 1px solid var(--border); }
.chat-rail-head + .cd-block { padding-top: 2px; }

/* The same origin sentence for a chat whose Chat details rail is hidden, above
   the transcript. Flat, and sharing the rail's link treatment: one sentence in
   two places, never two different sentences. */
.chat-origin-note {
  display: flex;
  gap: 10px;
  align-items: center;
  /* Clear of the header rule and of the Chat details tab over its corner. */
  margin: 12px 0;
  padding: 9px calc(34px + 12px) 9px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg2);
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.45;
}
.chat-origin-note-icon { flex: none; color: var(--fg3); }
@media (pointer: coarse) {
  .chat-origin-note { padding-right: calc(var(--touch) + 12px); }
}
.chat-origin-link {
  min-height: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-weight: 650;
  cursor: pointer;
  text-align: left;
  text-decoration: underline;
  text-decoration-color: var(--border-strong);
  text-underline-offset: 3px;
}
.chat-origin-link:hover { text-decoration-color: currentColor; }
.chat-origin-link:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}

.chat-rail-repo:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 4px;
  border-radius: var(--radius-xs);
}

/* Scroll-to-bottom float button — centered inside .chat-with-sidebar
   (which ends at the top of the composer) so bottom:12px stays 12px
   above the composer even when the textarea expands. Previously it was
   absolute to .chat-panel at bottom:72px and was overlapped by a
   tall composer. */
.scroll-to-bottom-btn {
  position: absolute;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  width: var(--touch);
  height: var(--touch);
  border-radius: 50%;
  background: var(--bg3);
  color: var(--fg);
  border: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.3);
  z-index: 10;
  transition: opacity 0.2s ease, transform 0.15s ease;
}
.scroll-to-bottom-btn:hover {
  background: var(--bg2);
  border-color: var(--fg2);
}
.scroll-to-bottom-btn:active {
  transform: translateX(-50%) scale(0.92);
}

/* Header */
.header-left {
  display: flex;
  /* One child now: the breadcrumb, which is a one- or two-line block of text.
     Centring it keeps the title row on the optical middle of whichever the
     block turns out to be. */
  align-items: center;
  min-width: 0;
  text-align: left;
}

/* The title header names the conversation only; project context lives in
   Chat details and the sidebar rather than competing with the title. */
.header-breadcrumb {
  display: flex;
  align-items: center;
  column-gap: 8px;
  min-width: 0;
  flex: 1;
  position: relative;
}

/* Rail mode: close and the title block share one vertical centre, and the row is
   the reading column's width (it starts where the column starts), so the rail can
   centre its title on the chat rather than on the whole header. */
/* ItemTitleRow's rail row, capped at the chat's reading measure. */
.header-breadcrumb .chat-title-row--rail { max-width: var(--chat-measure); }
.header-breadcrumb .chat-title-row--editing { flex: 1 1 auto; width: 100%; }

.title-input {
  font-weight: 600;
  /* Same step as the title it replaces, so renaming does not resize the text
     under the cursor. The literal 14px also ignored the font-scale setting. */
  font-size: var(--text-lg);
  /* Its own row, like the title it replaces, so renaming does not pull the
     title back up beside the scope. */
  align-self: center;
  background: var(--bg);
  border: 1px solid var(--accent);
  border-radius: 4px;
  color: var(--fg);
  padding: 2px 6px;
  font-family: var(--font);
  flex: 1 1 100%;
  min-width: 120px;
  width: 100%;
  box-sizing: border-box;
}

/* Messages: outer scroll container; inner content uses min-height:100% +
   flex-end so short chats sit above the composer without breaking scroll. */
.messages {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  /* The transcript never scrolls sideways: wide content (code, tables)
     scrolls inside its own box, and long tokens wrap. A stray horizontal
     bar used to appear while a turn streamed a long unbroken token. */
  overflow-x: hidden;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  /* The column already carries the page gutter; the transcript only keeps
     breathing room above and below. The scroll box reaches --chat-bleed past
     the column on each side and pads it back, so the text stays aligned while
     focus rings are not clipped by the horizontal overflow guard below. */
  margin-inline: calc(-1 * var(--chat-bleed));
  padding: 28px var(--chat-bleed) 24px;
  min-height: 0;
  position: relative;
}
.messages-content {
  display: flex;
  flex-direction: column;
  /* One rhythm between turns (~14px), below each message's action row. */
  gap: 14px;
  /* Pin the transcript to the bottom when it's shorter than the viewport, but
     collapse to 0 and scroll normally when it overflows. `margin-top: auto`
     is resolution-independent — unlike `min-height: 100%`, which resolved
     against `.messages` (no explicit height) to 0 in some engines and left
     short/streaming chats stuck at the top with dead space below. */
  margin-top: auto;
}

.messages--empty .messages-content {
  flex: 1;
  justify-content: center;
  margin-top: 0;
}

.chat-empty-state {
  width: 100%;
  max-width: 640px;
  margin: 0;
  padding: var(--space-5) 0;
  text-align: left;
}

.chat-empty-state h2 {
  margin: 0 0 4px;
  color: var(--fg);
  font-size: calc(20px * var(--font-scale));
  font-weight: 650;
  line-height: 1.2;
  letter-spacing: -0.02em;
}

.chat-empty-context {
  margin: 0;
  color: var(--fg3);
  font-size: var(--text-sm);
  line-height: 1.5;
}

.chat-empty-automation {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}

@media (pointer: coarse) {
  .chat-empty-automation {
    display: inline-flex;
    align-items: center;
    min-height: var(--touch);
  }
}

.chat-empty-automation:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.chat-empty-hint {
  max-width: none;
  text-align: center;
  color: var(--fg2);
  font-size: var(--text-base);
}

/* Geometry copied from .message.user / .message.assistant deliberately: the
   whole point is that the placeholder occupies the same box as the row that
   replaces it. */
.history-skeleton-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  min-width: 0;
}

.skel-msg {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 12px 14px;
  min-width: 0;
}

.skel-msg--assistant {
  align-self: stretch;
  margin-right: 48px;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-left: 3px solid color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: 4px 14px 14px 14px;
}

.skel-msg--user {
  align-self: flex-end;
  width: min(62%, calc(100% - 48px));
  margin-left: 48px;
  background: color-mix(in srgb, var(--accent2) 12%, var(--bg3));
  border: 1px solid var(--border-strong);
  border-radius: 14px 14px 2px 14px;
}

:root.theme-light .skel-msg--user {
  background: color-mix(in srgb, var(--accent2) 8%, var(--bg3));
  border-color: var(--border);
}

/* Matches a collapsed trace row: dashed, 98% wide, accent2 edge. */
.skel-trace {
  align-self: flex-start;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 98%;
  box-sizing: border-box;
  padding: 9px 12px;
  border: 1px dashed var(--border);
  border-left: 3px solid color-mix(in srgb, var(--accent2) 45%, transparent);
  border-radius: var(--radius);
  opacity: 0.85;
}

.skel-trace-chevron {
  color: var(--fg3);
  font-size: 9px;
  line-height: 1;
}

@media (hover: hover) and (pointer: fine) {
  .skel-msg--assistant { margin-right: 32px; }
  .skel-msg--user { margin-left: 32px; }
}

/* history-loading-inline / spinner removed — skeleton is self-explanatory */

.history-skeleton-line {
  display: block;
  height: 10px;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--bg2) 0%, var(--bg3) 50%, var(--bg2) 100%);
  background-size: 200% 100%;
  animation: history-skeleton-sweep 1.4s ease-in-out infinite;
}

.history-skeleton-line--wide { width: 84%; }
.history-skeleton-line--long { width: 92%; }
.history-skeleton-line--medium { width: 68%; }
.history-skeleton-line--short { width: 42%; }
.history-skeleton-line--trace { width: 96px; height: 9px; }

.history-loading-enter-active,
.history-loading-leave-active {
  transition: opacity 180ms ease, transform 180ms ease;
}

.history-loading-enter-from,
.history-loading-leave-to {
  opacity: 0;
  transform: translateY(6px);
}

@keyframes history-loading-enter {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

@keyframes history-loading-spin {
  to { transform: rotate(360deg); }
}

@keyframes history-skeleton-sweep {
  0% { background-position: 100% 0; }
  100% { background-position: -100% 0; }
}

@media (prefers-reduced-motion: reduce) {
  .history-skeleton-stack,
  .history-skeleton-line {
    animation: none;
  }
  .history-skeleton-stack { opacity: 0.9; }
}

.message-wrap {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 100%;
  min-width: 0;
}

.message-wrap {
  position: relative;
}

.message-wrap.user {
  align-self: flex-end;
  align-items: flex-end;
}

.message-wrap.assistant {
  align-self: flex-start;
}

/* The handed-over task spans the column: it is the brief the turns below
   answer, not a bubble the user typed. */
.message-wrap.task-handover-wrap {
  align-self: stretch;
}
.message-wrap.injected-prompt-wrap {
  align-self: stretch;
}

.message-row {
  display: flex;
  align-items: flex-start;
  min-width: 0;
  width: 100%;
  position: relative;
}

/* A reply's row stacks its prose over the action footer, so it is a column.
   A request's row is a column too, right-aligned, so its Copy chip lines up
   under the bubble instead of beside it. */
.message-wrap.user .message-row,
.message-wrap.assistant .message-row {
  flex-direction: column;
}

.message-wrap.user .message-row {
  align-items: flex-end;
}

.message {
  max-width: 100%;
  font-size: var(--text-base);
  line-height: 1.5;
  word-break: break-word;
  min-width: 0;
  transition: background 0.15s ease, border-color 0.15s ease;
}

/* The request: an accent-tinted bubble on the right, capped so a long prompt
   still reads as the user's turn rather than a second column of prose. */
.message.user {
  max-width: min(560px, 85%);
  padding: 10px 14px;
  background: color-mix(in srgb, var(--accent) 9%, var(--bg));
  border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border));
  border-radius: 12px;
  color: var(--fg);
}

/* The answer: plain prose on the page. A bubble around every reply made the
   transcript a stack of cards; the activity line above and the action footer
   below already mark where a turn starts and ends. */
.message.assistant {
  padding: 0;
  background: transparent;
  border: 0;
  line-height: 1.55;
}

/* The latest interim update under the collapsed live Working line: the
   open trace's newest text step (chatTrace.css draws the gutter rule, glyph
   and trace text), without the open trace's scroll box, clipped to ten
   lines until Show more. A new update replaces it in place; only its
   opacity eases in, so the height change is a single step the bottom pin
   absorbs. */
.trace-block.live .trace-body.live-update {
  max-height: none;
  overflow: visible;
}
.live-update-body {
  max-height: calc(1.5em * 10);
  overflow: hidden;
  animation: live-update-in 180ms var(--ease);
}
.live-update-body--expanded { max-height: none; }
.live-update--clipped .live-update-body {
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 3em), transparent);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 3em), transparent);
}
.live-update-more {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  margin-top: 2px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--fg2);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
}
.live-update-more:hover { color: var(--fg); }
.live-update-more:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}
@media (pointer: coarse) {
  .live-update-more { min-height: var(--touch); }
}
@keyframes live-update-in {
  from { opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .live-update-body { animation: none; }
}

/* A message's actions and the turn's facts. The row is always laid out, so it
   holds its height whether or not it shows: revealing it on hover never moves
   the transcript. Its buttons and facts fade in while the pointer is over the
   message or focus is inside it (Tab reaches the buttons, which is what shows
   them), and on a device with no hover they simply stay visible. A reply's
   Outputs disclosure leads the row and never fades: it is content, not an
   action. */
.message-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
  margin-top: 6px;
}
.message-wrap .message-actions > :is(.message-action-btn, .message-meta) {
  opacity: 0;
  transition: opacity 0.15s;
}
.message-wrap:hover .message-actions > :is(.message-action-btn, .message-meta),
.message-wrap:has(:focus-visible) .message-actions > :is(.message-action-btn, .message-meta) {
  opacity: 1;
}
.message-wrap:hover .message-actions > .message-action-btn:disabled,
.message-wrap:has(:focus-visible) .message-actions > .message-action-btn:disabled {
  opacity: 0.6;
}
@media (hover: none) {
  .message-wrap .message-actions > :is(.message-action-btn, .message-meta) { opacity: 1; }
  .message-wrap .message-actions > .message-action-btn:disabled { opacity: 0.6; }
}

/* A reply's buttons share the prose's left edge: the quiet button's own
   horizontal padding would otherwise indent the icon. The row stretches to
   the turn's width: as a column-flex item it would otherwise be max-content
   wide, so the facts strip could not shrink to the turn and got clipped at
   the transcript edge instead of scrolling inside it. */
.message-wrap.assistant .message-actions {
  align-self: stretch;
  margin-left: -8px;
}

.message-action-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--fg2);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-sm);
  white-space: nowrap;
  transition: color 0.12s, background 0.12s;
}

.message-action-btn svg {
  flex: none;
}

.message-action-btn:hover,
.message-action-btn:focus-visible {
  background: var(--bg3);
  color: var(--fg);
}

.message-action-btn:active {
  transform: scale(0.97);
}

.message-action-btn:disabled {
  cursor: default;
}
.message-wrap .message-actions > .message-action-btn.voice-playing {
  color: var(--accent);
}

/* Touch: the row keeps its 28px visual but each button grows a 44px hit
   area around it, so taps land without spreading the transcript out. */
@media (pointer: coarse) {
  .message-action-btn::after {
    content: '';
    position: absolute;
    inset: -8px 0;
  }
}

/* The turn's facts close the footer: when it finished, how long it took and
   what ran it, then what it cost. Context-window occupancy is deliberately
   absent — the rail states it as a meter against the window's size.
   The facts stay on one line beside the actions at every width: the zero
   flex-basis keeps them from breaking onto a line of their own, and when the
   pane cannot hold them the strip scrolls sideways. The first fact carries
   the auto margin, so the strip is right-aligned while there is room and both
   ends stay reachable once it overflows. A user message's send time is a
   single text-only flex container and keeps `flex-end`. */
.message-actions .message-meta {
  flex: 1 1 0;
  display: flex;
  flex-wrap: nowrap;
  justify-content: flex-start;
  gap: 2px 12px;
  min-width: 0;
  white-space: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-inline: contain;
}
.message-actions .message-meta > :first-child { margin-left: auto; }
.turn-duration {
  font: inherit;
  color: inherit;
  background: none;
  border: 0;
  padding: 4px 2px;
  text-decoration: underline dotted;
  text-underline-offset: 3px;
  cursor: pointer;
}
.turn-duration:is(:hover, :focus-visible, [aria-expanded="true"]) { color: var(--fg); }
@media (hover: none), (pointer: coarse) {
  .turn-duration { min-width: var(--touch); min-height: var(--touch); }
}
.message-wrap .message-actions > .message-meta:has(.turn-duration[aria-expanded="true"]) { opacity: 1; }
.message-actions > span.message-meta { justify-content: flex-end; }

.message-action-btn--busy {
  animation: action-busy-pulse 1s ease-in-out infinite;
}

@keyframes action-busy-pulse {
  50% { opacity: 0.35; }
}

.message.streaming {
  border-color: var(--accent);
}

.message.system {
  align-self: center;
  color: var(--fg2);
  font-size: var(--text-sm);
  width: 98%;
  max-width: 98%;
}

.reply-warning {
  align-self: flex-start;
  max-width: min(100%, 65ch);
  min-width: 0;
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.45;
  overflow-wrap: anywhere;
  border-radius: var(--radius);
  background: color-mix(in srgb, var(--warning) 6%, var(--bg));
  border: 1px solid color-mix(in srgb, var(--warning) 22%, var(--bg));
}
.reply-warning summary {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  padding: var(--space-2) var(--space-3);
  border-radius: inherit;
  cursor: pointer;
  list-style: none;
}
.reply-warning summary::-webkit-details-marker { display: none; }
.reply-warning summary:hover { background: color-mix(in srgb, var(--warning) 5%, transparent); }
.reply-warning:has(summary:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
.reply-warning:has(summary:focus-visible) summary { outline: none; }
.reply-warning summary > span { display: flex; flex-wrap: wrap; gap: 0 var(--space-2); user-select: none; }
.reply-warning strong { font-weight: 600; color: var(--fg); }
.reply-warning summary > svg:first-child { color: var(--warning); }
.reply-warning[open] summary > svg:last-child { transform: rotate(90deg); }
.reply-warning p {
  margin: 0 var(--space-3);
  padding: var(--space-2) 0 var(--space-3);
  border-top: 1px solid color-mix(in srgb, var(--fg) 14%, transparent);
  white-space: pre-wrap;
}

.retry-btn, .chat-login :deep(.login-btn) {
  margin-top: 6px;
  padding: 8px 16px;
  background: var(--bg3);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-family: var(--font);
  font-size: var(--text-sm);
  font-weight: 600;
  cursor: pointer;
}
.retry-btn:hover:not(:disabled), .chat-login :deep(.login-btn:hover:not(:disabled)) { background: var(--border-strong); border-color: var(--fg2); }
.retry-btn:active:not(:disabled), .chat-login :deep(.login-btn:active:not(:disabled)) { transform: scale(0.97); }
/* A disabled action reads as unavailable (same treatment as .btn-primary);
   the note under the card says why. */
.retry-btn:disabled, .chat-login :deep(.login-btn:disabled) {
  background: transparent;
  border-color: var(--border);
  color: var(--fg3);
  cursor: not-allowed;
  transform: none;
}
@media (pointer: coarse) {
  .retry-btn, .chat-login :deep(.login-btn) { min-height: var(--touch); }
}
.error-actions {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.error-actions > .chat-login { display: contents; }
.error-actions:has(> .retry-btn + .chat-login) {
  max-width: 24rem;
}
.error-actions:has(> .retry-btn + .chat-login) > .retry-btn,
.error-actions > .retry-btn + .chat-login :deep(.login-btn) {
  flex: 1 1 0;
  min-width: 0;
  margin: 0;
  padding-inline: var(--space-2);
  overflow-wrap: anywhere;
}

.fix-btn { color: var(--accent); border-color: var(--accent); }
.fix-btn:hover:not(:disabled) { background: var(--accent); color: var(--bg); border-color: var(--accent); }

@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }

/* Message content (markdown) */
.message-content {
  min-width: 0;
  overflow-wrap: break-word;
}
/* Code: a raised card, not text on the page background. Inline code is a
   quiet chip; fenced blocks (lib/safeMarkdown.ts emits the wrapper, a header
   strip with the language and the copy button, then the pre) scroll inside
   the card instead of wrapping, so logs and JSON keep their shape. */
.message-content :deep(pre) {
  margin: 8px 0;
  padding: 12px 14px;
  overflow-x: auto;
  max-width: 100%;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: color-mix(in srgb, var(--bg2) 70%, var(--bg3));
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.6;
  white-space: pre;
  tab-size: 2;
}

.message-content :deep(code) {
  padding: 1px 5px;
  border: 1px solid color-mix(in srgb, var(--fg) 10%, transparent);
  border-radius: 5px;
  background: color-mix(in srgb, var(--fg) 7%, transparent);
  color: var(--ink-code, var(--fg));
  font-family: var(--font-mono);
  font-size: 0.88em;
}

.message-content :deep(pre code) {
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: inherit;
}

/* Anchored on .chat-panel so it also covers traces and the streaming text. */
.chat-panel :deep(.code-block) {
  min-width: 0;
  margin: 10px 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: color-mix(in srgb, var(--bg2) 70%, var(--bg3));
}

.chat-panel :deep(.code-block-head) {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 34px;
  padding: 0 6px 0 14px;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg3) 55%, transparent);
}

.chat-panel :deep(.code-block-lang) {
  flex: 1;
  min-width: 0;
  color: var(--fg3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  letter-spacing: 0.02em;
}

.chat-panel :deep(.code-block pre) {
  width: 100%;
  box-sizing: border-box;
  margin: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.chat-panel :deep(.code-copy-btn) {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--bg-elev);
  color: var(--fg);
  font-family: var(--font);
  font-size: var(--text-xs);
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  user-select: none;
  transition: background 120ms var(--ease), color 120ms var(--ease), border-color 120ms var(--ease);
}

/* Touch: a full touch target without moving the header. */
@media (hover: none) {
  .chat-panel :deep(.code-copy-btn::after) {
    content: '';
    position: absolute;
    inset: -9px -6px;
  }
}

.chat-panel :deep(.code-copy-btn:hover),
.chat-panel :deep(.code-copy-btn:focus-visible) {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-elev));
}

.chat-panel :deep(.code-copy-btn:active) {
  transform: scale(0.96);
}

.chat-panel :deep(.code-copy-btn[data-copy-state="copied"]) {
  color: var(--success);
  border-color: color-mix(in srgb, var(--success) 45%, var(--border));
}

.chat-panel :deep(.code-copy-btn[data-copy-state="failed"]) {
  color: var(--error-text);
  border-color: color-mix(in srgb, var(--error) 45%, var(--border));
}

.message-content :deep(:is(h1, h2, h3, h4)) {
  margin-top: 1.2em;
  margin-bottom: 0.4em;
  line-height: 1.35;
  font-weight: 700;
  color: var(--ink-heading, inherit);
}
/* A colour theme may give bold its own ink; a link's or heading's bold keeps theirs. */
.message-content :deep(:is(strong, b)) { color: var(--ink-emphasis, inherit); }
.message-content :deep(:is(a, h1, h2, h3, h4) :is(strong, b)) { color: inherit; }
.message-content :deep(h1) { font-size: 1.35em; }
.message-content :deep(h2) { font-size: 1.18em; }
.message-content :deep(h3) { font-size: 1.08em; }

.message-content :deep(p) { margin: 4px 0; }
.message-content :deep(ul),
.message-content :deep(ol) {
  padding-left: 1.35em;
  margin: 4px 0;
  list-style-position: inside;
}
/* Collapse the leading/trailing margin of the first/last markdown block so
   the bubble padding isn't compounded by a paragraph margin. */
.message-content :deep(:first-child) { margin-top: 0; }
.message-content :deep(:last-child) { margin-bottom: 0; }
.message-content :deep(li) { padding-left: 0; }
.message-content :deep(a) {
  color: var(--ink-link, var(--accent));
  text-decoration: underline;
}
.message-content :deep(a:hover) {
  color: var(--ink-link, var(--accent-strong));
}
.message-content :deep(hr) {
  border: 0;
  border-top: 1px solid var(--border);
  margin: 1.25em 0;
}

/* Quoted "comment" context (see lib/commentContext.ts) rendered as a quote
   card in the user's own bubble. The same tags are the boundary the model
   reads; here they're just styled. */
.message-content :deep(user-comment-reference) {
  display: block;
  margin: 6px 0 10px;
}
.message.user .message-content :deep(user-comment-reference:last-of-type:not(:last-child)) {
  padding-bottom: 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--fg) 24%, transparent);
}
.message-content :deep(reference-source) {
  display: block;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.5px;
  text-transform: uppercase;
  color: var(--fg2);
  margin-bottom: 4px;
}
.message-content :deep(quoted-text) {
  display: block;
  white-space: pre-wrap;
  color: var(--fg2);
  font-style: italic;
  background: var(--bg);
  border-left: 3px solid var(--accent);
  border-radius: 6px;
  padding: 8px 12px;
  margin: 4px 0;
}
.message-content :deep(user-comment) {
  display: block;
  white-space: pre-wrap;
  color: var(--fg);
  font-style: normal;
  font-weight: normal;
  margin-top: 8px;
}
.message-content :deep(quoted-text p:first-child),
.message-content :deep(user-comment p:first-child) {
  margin-top: 0;
}
.message-content :deep(quoted-text p:last-child),
.message-content :deep(user-comment p:last-child) {
  margin-bottom: 0;
}
.message-content :deep(quoted-text > br:first-child),
.message-content :deep(user-comment > br:first-child),
.message-content :deep(quoted-text > br:last-child),
.message-content :deep(user-comment > br:last-child) {
  display: none;
}
/* A quote: a calm accent rule and a faint surface, upright text at full
   legibility. Italic grey on the page colour was close to invisible. */
.message-content :deep(blockquote) {
  margin: 10px 0;
  padding: 8px 14px;
  border-left: 2px solid color-mix(in srgb, var(--accent) 70%, transparent);
  border-radius: 0 8px 8px 0;
  background: color-mix(in srgb, var(--accent) 6%, var(--bg2));
  color: var(--fg);
}
.message-content :deep(blockquote > :first-child) { margin-top: 0; }
.message-content :deep(blockquote > :last-child) { margin-bottom: 0; }

/* File-path links produced by linkifyHtml/linkifyText. Subtle dotted
   underline so they're discoverable but don't look like external URLs. */
.message-content :deep(a.file-link),
.activity-line :deep(a.file-link),
:deep(a.file-link) {
  color: inherit;
  text-decoration: underline dotted;
  text-underline-offset: 2px;
  cursor: pointer;
}
/* A tool call whose result came back is_error (#1416). */
.activity-line.failed { color: var(--error-text); }
.message-content :deep(a.file-link:hover),
.activity-line :deep(a.file-link:hover),
:deep(a.file-link:hover) {
  color: var(--accent);
  text-decoration: underline solid;
}
/* A reference to another conversation (#1768). An ordinary accent link, so
   it reads as a link into the app and not as the dotted file-path chip. */
.message-content :deep(a.chat-link),
:deep(a.chat-link) {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.message-content :deep(a.chat-link:hover),
:deep(a.chat-link:hover) {
  color: var(--accent-strong);
}
/* A wide table may run past the reading measure into the empty space on its
   right (up to --chat-wide), so its columns stay readable instead of
   scrolling inside a narrow box; it still scrolls once that runs out. */
.message-content :deep(.markdown-table-scroll) {
  width: fit-content;
  max-width: min(
    var(--chat-wide),
    calc(100% + max(0px, (100cqw - var(--chat-measure)) / 2) - var(--space-2))
  );
  overflow-x: auto;
  margin: 8px 0;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  overscroll-behavior-inline: contain;
  -webkit-overflow-scrolling: touch;
}
/* User bubbles are right-aligned, so there is no free space to their right. */
.message.user .message-content :deep(.markdown-table-scroll) {
  max-width: 100%;
}
.message-content :deep(.markdown-table-scroll:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.message-content :deep(table) {
  min-width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  margin: 0;
  font-size: var(--text-sm);
}
.message-content :deep(th),
.message-content :deep(td) {
  padding: 7px 10px;
  border-right: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  vertical-align: top;
  word-break: normal;
  overflow-wrap: normal;
}
.message-content :deep(tr > :last-child) {
  border-right: 0;
}
.message-content :deep(tbody tr:last-child > td) {
  border-bottom: 0;
}
.message-content :deep(th) {
  background: var(--bg3);
  font-weight: 600;
  text-align: left;
}
.message-content :deep(tbody tr:nth-child(even) > td) {
  background: color-mix(in srgb, var(--fg) 2.5%, transparent);
}
.message-content :deep(tbody tr > td:first-child) {
  font-weight: 600;
}

.message-meta {
  font-size: var(--text-xs);
  color: var(--fg3);
  margin-top: 6px;
  line-height: 1.3;
}

/* Proportional, not mono: mono set the facts ~40% wider, which pushed them
   off the buttons' line onto one of their own on an ordinary pane. Tabular
   figures keep the numbers steady. */
.message-actions .message-meta {
  margin-top: 0;
  font-variant-numeric: tabular-nums;
}

.message.user .message-meta {
  text-align: right;
}

/* Marks a turn fired by an automation. Accent-coloured so it reads as a
   property of the message, not as part of the timestamp next to it. */
.unattended-mark {
  color: var(--accent);
  font-weight: 600;
  letter-spacing: 0.02em;
  margin-right: 6px;
}
.tokens-group {
  white-space: nowrap;
  display: inline-block;
}
.tokens-group :deep(.token-number) {
  color: var(--fg);
  font-weight: 500;
}

.message-attachments { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
.message-image-link, .message-file {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  min-height: 32px;
  padding: 0 10px 0 3px;
  border: 1px solid color-mix(in srgb, var(--accent2) 45%, var(--border));
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--accent2) 12%, transparent);
  color: var(--fg);
  font: inherit;
  font-size: var(--text-xs);
  line-height: 1.35;
}
.message-image-link { cursor: zoom-in; }
.message-image-link:hover .message-image-label { color: var(--accent2); }
.message-image-link:focus-visible { outline: 2px solid var(--accent2); outline-offset: 1px; }
.message-image-label { white-space: nowrap; }
@media (pointer: coarse) { .message-image-link, .message-file { min-height: var(--touch); } }
.message-file-icon { flex: none; color: var(--accent2); box-sizing: content-box; padding: 5px; }
.message-file-name { display: flex; min-width: 0; max-width: 240px; white-space: nowrap; }
.message-file-name > :first-child { overflow: hidden; text-overflow: ellipsis; }
.message-file-icon, .message-image {
  border-radius: 50%;
  background: var(--bg);
}
.message-image {
  flex: none;
  width: 24px;
  height: 24px;
  object-fit: cover;
}

/* The chip whose edit popover is open. */
.comment-chip.is-editing {
  border-color: var(--accent2);
  background: color-mix(in srgb, var(--accent2) 20%, transparent);
}

/* Dock strip: the single counted line for everything the dock defers. */
.dock-strip-wrap {
  flex-shrink: 0;
}

.dock-strip {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: var(--touch);
  padding: var(--space-2) 12px;
  border: 0;
  border-radius: var(--radius);
  background: none;
  color: var(--fg2);
  font-family: var(--font);
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
  flex-wrap: wrap;
}

.dock-strip:hover { background: var(--bg2); }

.dock-strip:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.dock-chevron { color: var(--fg3); flex-shrink: 0; }

.dock-strip-items {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  min-width: 0;
}

.dock-pill {
  padding: 2px var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  color: var(--fg2);
  font-size: var(--text-xs);
  white-space: nowrap;
}

/* Deferred blocking work is still the user's move, so it is marked — but it
   stays outlined rather than filled, because the filled treatment belongs to
   the one item actually expanded above. */
.dock-pill--blocking {
  border: 1px solid var(--warning);
  color: var(--warning);
  background: none;
}

/* Slash-command picker styles are shared with SlashCommandPicker.vue through
   slashCommands.css; the @-mention picker below reuses the same classes. */

.mention-picker-row {
  min-height: var(--touch);
  box-sizing: border-box;
  touch-action: manipulation;
}
.mention-picker-kind {
  color: var(--accent2);
  font-family: var(--font-mono);
  font-size: 0.75em;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  flex-shrink: 0;
}
.mention-picker-row .commands-picker-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Input bar */
.archived-notice .listen-controls { flex: 1 1 100%; }
.input-bar {
  display: flex;
  flex-shrink: 0;
  box-sizing: border-box;
  /* The composer surface carries its own border; the bar only leaves room
     under it. No bottom safe-area inset: in standalone PWA mode that would
     reserve ~34px for the home indicator, which iOS already reserves. */
  padding: 4px 0 16px;
}
/* The same surface contracts around the voice controls. Keep the bottom
   edge anchored so the primary action stays within reach. */
.composer-surface.voice-dock {
  position: relative;
  border-radius: calc(var(--touch) / 2 + 8px);
}
.composer-surface.voice-dock .input-actions.composer-bar--voice.composer-bar--compact {
  --bar-button: var(--touch);
  gap: 4px;
  padding: 0;
  border: 0;
  min-height: var(--touch);
  flex-wrap: nowrap;
}
.voice-dock .input-actions.composer-bar--voice .composer-more-btn { margin: 0; }
@media (prefers-reduced-motion: no-preference) {
  .composer-surface { transition-property: border-radius, border-color, box-shadow; }
  .composer-surface.voice-dock { animation: voice-enter 220ms cubic-bezier(.16,1,.3,1); }
  @keyframes voice-enter {
    from { padding-top: 65px; border-radius: var(--radius-composer); }
  }
}
.voice-text-target,
.voice-actions-target { display: contents; }
/* Extra actions (recording, background work, attachments with secondary
   voice) can require another row. Let the normal toolbar shrink its labels. */
.composer-surface .input-actions {
  --bar-button: 36px;
  row-gap: 2px;
}
.input-actions:has(.composer-activity-segs, .voice-start.image-btn), .input-actions.composer-bar--dictating {
  flex-wrap: wrap;
  justify-content: flex-end;
}
.input-actions:has(.chat-loop-chip):has(.composer-activity-count):has(.dictate) {
  flex-wrap: nowrap;
}
/* Keep the six controls on one row while shrinking the two labelled chips.
   Reserve one target for Model first, then let Loop take its clamped width. */
.input-actions:has(.chat-loop-chip):has(.composer-activity-count):has(.dictate) .composer-model {
  flex: 1 1 var(--bar-button);
  min-width: var(--bar-button);
  max-width: max-content;
}
.input-actions:has(.chat-loop-chip):has(.composer-activity-count):has(.dictate) :deep(.composer-activity) {
  flex: 0 0 auto;
  margin-inline-start: auto;
}
.compact-model { display: none; }
.input-actions :deep(.chat-loop-chip) {
  max-width: 34%;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}
@media (pointer: coarse), (max-width: 700px) {
  .input-actions.composer-bar { --bar-button: var(--touch); }
}
@container chat-composer (width < 560px) {
  .input-actions:has(.chat-loop-chip) .composer-kbd { display: none; }
}
@container chat-composer (width < 356px) {
  .input-actions:has(.chat-loop-chip) :deep(.model-picker-summary) {
    justify-content: center;
    width: var(--bar-button);
    height: var(--bar-button);
    padding: 0;
    border-color: transparent;
    background: transparent;
  }
  .input-actions:has(.chat-loop-chip) :deep(.model-picker-summary > :not(.compact-model)) { display: none; }
  .input-actions:has(.chat-loop-chip) .compact-model { display: block; }
}
@container chat-composer (width < 298px) {
  .input-actions :deep(.chat-loop-chip) {
    width: var(--bar-button);
    height: var(--bar-button);
    justify-content: center;
    padding: 0;
  }
  .input-actions :deep(.chat-loop-chip__label) { display: none; }
  .input-actions :deep(.chat-loop-chip svg) { width: 18px; height: 18px; }
  .input-actions:has(.chat-loop-chip) :deep(.composer-activity:not(:has(button))) { display: none; }
}
@container chat-pane (width < 390px) {
  .composer-surface .input-actions:has(.chat-loop-chip) {
    column-gap: 2px;
    justify-content: space-between;
  }
}
@container chat-pane (width < 460px) {
  .composer-surface .input-actions:has(.chat-loop-chip):has(.composer-activity-count):has(.dictate) {
    --six-gap: 2px;
    column-gap: var(--six-gap);
  }
  .input-actions:has(.chat-loop-chip):has(.composer-activity-count):has(.dictate) :deep(.chat-loop-chip) {
    flex: 0 1 auto;
    min-width: var(--bar-button);
    max-width: clamp(var(--bar-button), 100% - 5 * (var(--bar-button) + var(--six-gap)), 34%);
  }
}
@container chat-pane (width < 350px) {
  .composer-surface .input-actions:has(.chat-loop-chip):has(.composer-activity-count):has(.dictate) {
    --six-gap: 0px;
  }
}
@container chat-pane (width < 300px) {
  .input-actions:has(.chat-loop-chip):has(.composer-activity-count):has(.dictate) {
    flex-wrap: wrap;
  }
}
@container chat-split (width < 350px) {
  .input-actions:has(.chat-loop-chip):has(.composer-activity-count):has(.dictate) {
    flex-wrap: wrap;
  }
}
@container chat-pane (width < 256px) {
  .input-actions { flex-wrap: wrap; }
}
.composer-bar--voice .composer-kbd { display: none; }
/* Voice mode parks focus here for Space and Enter. The bar itself is not a control. */
.composer-bar:focus { outline: none; }
.composer-bar:not(.composer-bar--voice):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.composer-surface .send-btn.is-stop { background: var(--bg3); color: var(--fg); }
.composer-surface .send-btn.is-stop:hover { background: color-mix(in srgb, var(--error) 22%, var(--bg3)); }

/* Compact composer: only when the full control row does not fit on one line,
   keep the primary action and move the other controls into one options menu. */
.composer-surface .composer-bar { position: relative; }
.composer-surface .composer-more-btn {
  display: none;
  position: relative;
  flex: none;
  align-items: center;
  justify-content: center;
  width: var(--bar-button);
  height: var(--bar-button);
  padding: 0;
  border: 0;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--fg2);
  cursor: pointer;
  transition: background 120ms var(--ease), color 120ms var(--ease);
}
.composer-surface .composer-more-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.composer-more-dot {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 0 2px var(--bg2);
}
.composer-surface .input-actions.composer-bar--compact {
  flex-wrap: nowrap;
  justify-content: space-between;
  align-items: center;
  column-gap: var(--space-3);
  row-gap: 0;
}
.composer-surface .composer-bar--compact .composer-more-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--fg2);
}
.composer-surface .composer-bar--compact .composer-more-btn:hover { color: var(--fg); background: var(--bg3); }
.composer-bar--compact :deep(.composer-model) {
  position: absolute;
  left: 2px;
  top: calc(50% - var(--bar-button) / 2);
  width: var(--bar-button);
  height: var(--bar-button);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  overflow: hidden;
}
.composer-bar--compact :deep(.composer-model--picking) {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  overflow: visible;
}
.composer-bar--compact :deep(.composer-model--picking .model-picker-summary) {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}
.composer-surface .composer-more-btn[data-state="open"] { background: var(--bg3); color: var(--fg); }
.composer-bar--compact :deep(.chat-loop-chip),
.composer-bar--compact :deep(.composer-attach),
.composer-bar--compact :deep(.composer-activity),
.composer-bar--compact:not(.composer-bar--dictating) :deep(.dictate),
.composer-bar--compact :deep(.voice-start.image-btn) { display: none; }
.composer-bar--compact .composer-kbd { display: none; }
.composer-surface .input-actions.composer-bar--compact.composer-bar--dictating {
  column-gap: var(--space-1);
}
.composer-bar--dictating .composer-more-btn { margin-inline-end: auto; }

.archived-notice {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2) var(--space-3);
  padding: 7px 7px 7px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-composer);
  background: var(--bg2);
}

.archived-notice-text {
  margin: 0;
  color: var(--fg2);
  font-size: var(--text-sm);
}

.archived-notice-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-left: auto;
}
/* It stands in for the composer, so its buttons are pills like the composer's
   own controls and sit concentric inside its rounded corners. */
.archived-notice-actions .btn-small { border-radius: var(--radius-pill); }

/* On a phone the actions take their own full-width row, as even buttons. */
@media (max-width: 767px) {
  .archived-notice { padding: 10px; }
  .archived-notice-text { padding: 0 6px; }
  .archived-notice-actions { flex: 1 1 100%; }
  .archived-notice-actions .btn-small { flex: 1 1 auto; }
}

.stop-icon {
  font-size: 14px;
  line-height: 1;
  display: inline-block;
}

.queued-messages,
.queued-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.queued-messages {
  padding: 6px 0;
  gap: 0;
  flex-shrink: 0;
}
/* Capped so an expanded queue scrolls by itself instead of pushing the
   transcript off screen. The inset keeps row focus rings inside the clip. */
.queued-list {
  max-height: min(var(--app-h, 100dvh) * 0.4, 26rem);
  margin: -3px;
  padding: 3px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.queued-list > .queued-chip { flex-shrink: 0; }
.queued-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  column-gap: 8px;
}
.queued-toggle,
.queued-count {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--fg2);
  padding: 4px 8px;
}
.queued-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: var(--touch);
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  text-align: start;
  cursor: pointer;
}
.queued-toggle svg { flex-shrink: 0; }
.queued-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }
.queued-send-all { margin-left: auto; }
.queued-chip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 12px;
  row-gap: 2px;
  padding: 4px 4px 4px 12px;
  background: var(--bg3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  /* Same tier as the composer's own text: the queue sat below it at a fixed
     13px and never answered the Appearance text-size setting. */
  font-size: var(--text-base);
  color: var(--fg2);
}
.queued-chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
@media (prefers-reduced-motion: no-preference) {
  .unsent {
    clip-path: inset(0);
    transition: clip-path 190ms var(--ease), opacity 140ms var(--ease);
    @starting-style { clip-path: inset(0 0 100%); opacity: .35; }
  }
}
.queued-body {
  flex: 1000 1 240px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 0;
}
.queued-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
}
.unsent-reason {
  font-size: var(--text-sm);
  color: var(--fg2);
  overflow-wrap: anywhere;
}
.queued-label {
  font-size: var(--text-xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--accent);
  flex-shrink: 0;
}
/* Unsent drafts share the base chip styles; only the actual queue pairs
   a message and its state with a compact action group. */
.queued-messages .queued-chip { column-gap: 6px; padding: 2px 2px 2px 10px; }
.queued-messages .queued-body { flex: 1 1 7em; padding: 2px 0; }
.queued-state { font-size: var(--text-sm); color: var(--fg2); }
.queued-actions { display: flex; align-items: center; margin-left: auto; }
.queued-send-all,
.queued-send-now {
  min-height: var(--touch);
  padding: 4px 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--accent);
  font-size: var(--text-sm);
  font-weight: 600;
  cursor: pointer;
}
.queued-toggle:hover,
.queued-send-all:hover,
.queued-send-now:hover { background: var(--bg2); }
.queued-toggle:focus-visible,
.queued-send-all:focus-visible,
.queued-send-now:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.queue-notice {
  padding: 0 0 6px;
  margin: 0;
  font-size: 12px;
  color: var(--fg2);
}
/* AskUserQuestion picker. Same docking pattern as the permission card so
   the model's structured question doesn't get lost in the trace. */
.question-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0 0 8px;
  padding: 12px 14px;
  background: var(--bg2);
  border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border));
  border-radius: 12px;
  flex-shrink: 0;
  max-height: 50vh;
  overflow-y: auto;
}
.question-form-card {
  overflow: hidden;
  height: max-content;
  flex-shrink: 1;
  min-height: var(--question-min, 0px);
  max-height: 60dvh;
}
.question-form-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 10px;
  min-height: 44px;
  overflow-y: auto;
}
.question-form-body > * { flex-shrink: 0; }
.question-form-body:focus-visible,
.question-form-body:focus {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.question-form-card .question-card-actions .btn-small:focus-visible,
.question-form-card .question-card-actions .btn-small:focus {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.question-form-card > .question-card-header,
.question-form-card > .question-card-actions { flex-shrink: 0; }
:global(:root.keyboard-open .question-form-card) { max-height: calc(var(--app-h) * 0.6); }
/* Leave room for scaled, multiline options above a growing draft in landscape.
   Keep the header's touch target clear of the scrolling options. */
@media (max-height: 500px) and (min-width: 769px) {
  .question-form-card {
    padding-block: 10px var(--space-1);
    row-gap: var(--space-1);
  }
  @media (pointer: coarse) {
    .question-form-card .question-card-dismiss { margin-bottom: calc(-1 * var(--space-1)); }
  }
  .question-form-card .question-option {
    /* Leave clearance for fractional line heights when scrolling a wrapped
       option into view. Short options retain the 44px minimum. */
    padding-block: 2px;
    line-height: 1.3;
  }
  .question-form-card .question-option-desc { line-height: 1.3; }
}
/* A short pane (a phone in landscape) cannot hold an open question card and
   the two-row composer (#2774). While the question waits, the composer folds
   to one row: the prompt and the send/stop action. The model picker, attach
   and hints come back when the card closes (answer or cancel the question
   first). Keep the media query in sync with
   SHORT_PANE_QUERY in the script. */
@media (max-height: 500px) {
  .composer-surface--question {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 4px;
  }
  .composer-surface--question > .pending-attachments { flex: 1 0 100%; }
  .composer-surface--question > .chat-input { flex: 1 1 0; width: auto; min-width: 0; }
  .composer-surface--question > .composer-bar {
    /* The folded bar takes its width from the action button. */
    container-type: normal;
    flex: none;
    padding: 0;
    border-top: 0;
  }
  .composer-surface--question .composer-model,
  .composer-surface--question .image-btn,
  .composer-surface--question .composer-kbd { display: none; }
}
.question-card-header {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg);
}
.question-card-icon { font-size: 16px; color: var(--accent); }
.question-card-note { margin: 0; font-size: 12px; line-height: 1.4; color: var(--fg2); }
.question-card-title { flex: 1 1 auto; }
.capability-countdown {
  flex: 0 0 auto;
  font-size: 12px;
  font-weight: 500;
  color: var(--fg2);
  font-variant-numeric: tabular-nums;
}
.question-card-dismiss {
  background: transparent;
  border: 0;
  color: var(--fg2);
  font-size: 18px;
  cursor: pointer;
  padding: 0 4px;
  line-height: 1;
}
.question-card-dismiss:hover { color: var(--fg); }

.question-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.question-block-header { display: flex; gap: 6px; align-items: center; }
.question-block-chip {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
  background: var(--bg);
  border: 1px solid var(--border);
  padding: 1px 6px;
  border-radius: 3px;
}
.question-block-multi {
  font-size: 11px;
  color: var(--fg2);
  font-style: italic;
}
.question-block-prompt {
  font-size: 13px;
  color: var(--fg);
  line-height: 1.4;
}
.question-options {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.question-option, :deep(.input-request .input-choice) {
  min-width: 0;
  min-height: 44px;
  overflow-wrap: anywhere;
  padding: var(--space-2);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  color: var(--fg);
  font: var(--text-base)/1.4 var(--font);
  cursor: pointer;
}
.question-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  text-align: left;
  transition: background 120ms var(--ease), border-color 120ms var(--ease);
}
.question-option:hover, :deep(.input-request .input-choice:hover) { background: var(--bg2); }
.question-option.selected, :deep(.input-request .input-choice:has(:checked)) {
  background: var(--bg2);
  border-color: var(--accent);
  box-shadow: inset 2px 0 0 var(--accent);
}
.question-option-main {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
/* Keeps a wrapped description aligned under its label rather than under the
   badge. */
.question-option-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
/* Keyboard chip: low-emphasis on purpose so it reads as a hint next to the
   label rather than as numbering the model wrote. */
.question-option-key, :deep(.input-request .question-option-key) {
  flex: none;
  min-width: 18px;
  padding: 1px 5px;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
  text-align: center;
  color: var(--fg2);
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: 3px;
}
.question-option.selected .question-option-key {
  color: var(--accent);
  border-color: var(--accent);
}
.question-option-label { font-weight: 600; }
.question-option-desc { font-size: var(--text-sm); color: var(--fg2); line-height: 1.4; }
.reply-choices { flex: none; min-width: 0; margin-block: var(--space-3); }
.reply-choice { display: grid; grid-template-columns: minmax(0, 1fr) 44px; gap: var(--space-1); }
.reply-choice .question-option { justify-content: center; }
.reply-choice .question-option-main { width: 100%; flex-wrap: wrap; }
.reply-choice .question-option-text { flex: 1 1 8rem; min-width: 0; white-space: pre-wrap; }
.reply-choice .command { font-family: var(--font-mono); }
.reply-send { margin-inline-start: auto; color: var(--accent); font-weight: 600; }
.reply-edit {
  display: grid; place-items: center; align-self: center; min-height: 44px;
  color: var(--fg2); background: none; border: 0; border-radius: var(--radius); cursor: pointer;
}
.reply-edit:hover { color: var(--fg); background: var(--bg2); }
.question-other {
  width: 100%;
  padding: 6px 8px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-family: var(--font);
  font-size: 13px;
  color: var(--fg);
}
.question-other:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
.question-card-actions { display: flex; justify-content: flex-end; gap: 8px; }
.question-card-error {
  color: var(--error-text);
  font-size: 12px;
  line-height: 1.4;
}
.question-validation {
  margin: 0;
  color: var(--error-text);
  font-size: 12px;
  line-height: 1.35;
}
.question-option:disabled,
.question-other:disabled,
.question-card-dismiss:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* Native question controls are frequently completed one-handed on a phone.
   Keep their full hit areas at the shared touch minimum while leaving the
   denser desktop controls unchanged. The narrow-width companion covers a
   resized desktop window, where a touch screen may still report a fine
   pointer. */
@media (pointer: coarse), (max-width: 768px) {
  .question-card-dismiss {
    display: grid;
    place-items: center;
    min-width: var(--touch);
    min-height: var(--touch);
    margin: -9px -10px -9px 0;
    padding: 0;
  }
  .question-option,
  .question-other,
  .question-card-actions .btn-small {
    min-height: var(--touch);
  }
  .question-option { justify-content: center; }
  .question-other {
    padding: 10px 12px;
    font-size: 16px;
  }
}

/* Pending Auto-mode permission prompts. Sticks above the input until the
   user answers. Chrome uses --warning (this is a "waiting on you" state,
   not an action) so --accent reads as a single, unambiguous signal on the
   Approve button rather than being smeared across the whole card. */
.permission-requests {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 0 8px;
  flex-shrink: 0;
}

.permission-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  background: color-mix(in srgb, var(--warning) 7%, var(--bg2));
  border: 1px solid color-mix(in srgb, var(--warning) 45%, var(--border));
  border-radius: 12px;
  font-size: var(--text-sm);
  animation: permission-pulse 1.4s ease-out;
}

@keyframes permission-pulse {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--warning) 40%, transparent); }
  100% { box-shadow: 0 0 0 8px color-mix(in srgb, var(--warning) 0%, transparent); }
}

.permission-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--fg);
  line-height: 1.4;
}

.permission-icon {
  width: 16px;
  height: 16px;
  color: var(--warning);
  flex-shrink: 0;
}

.permission-tool {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--fg);
  flex-shrink: 0;
}

.permission-message {
  color: var(--fg2);
  font-size: 12px;
  flex: 1 1 auto;
  min-width: 0;
}

.permission-input {
  margin: 0;
  padding: 8px 10px;
  background: var(--bg);
  border: 0;
  border-radius: 8px;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--fg);
  max-height: 220px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.permission-cwd {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  color: var(--fg2);
  font-size: var(--text-xs);
}

.permission-cwd code {
  min-width: 0;
  color: var(--fg);
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}

/* Labelled argument rows. Key column is sized to content and clamped so a
   long `prompt` value keeps most of the width; the whole block scrolls as one
   unit rather than each value clipping on its own. */
.permission-args {
  display: grid;
  grid-template-columns: minmax(0, max-content) minmax(0, 1fr);
  gap: 2px 10px;
  margin: 0;
  padding: 8px 10px;
  background: var(--bg);
  border: 0;
  border-radius: 8px;
  font-size: var(--text-xs);
  max-height: 220px;
  overflow: auto;
}

.permission-args dt {
  font-family: var(--font-mono);
  color: var(--fg2);
  opacity: 0.75;
  white-space: nowrap;
}

.permission-args dd {
  margin: 0;
  min-width: 0;
  color: var(--fg);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.permission-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.btn-approve, .btn-deny {
  min-height: 44px;
  padding: 8px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  cursor: pointer;
  font-family: var(--font);
  font-size: var(--text-sm);
  font-weight: 600;
  transition: background 120ms var(--ease), border-color 120ms var(--ease), transform 120ms var(--ease);
}
/* Keyboard chip on the permission buttons, mirroring the question-option key
   hint. Low-emphasis so it reads as a shortcut, not as part of the label. */
.permission-key {
  display: inline-block;
  min-width: 16px;
  margin-right: 6px;
  padding: 0 4px;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 600;
  line-height: 1.5;
  text-align: center;
  color: var(--fg2);
  background: color-mix(in srgb, var(--fg) 8%, transparent);
  border: 1px solid currentColor;
  border-radius: 3px;
  opacity: 0.75;
}
.btn-approve .permission-key { color: inherit; }
.btn-approve {
  background: var(--accent);
  color: var(--on-accent);
  border-color: var(--accent);
}
.btn-approve:hover { background: var(--accent-strong); }
.btn-approve:active { transform: scale(0.96); }
.btn-deny {
  background: var(--bg3);
  color: var(--fg);
}
.btn-deny:hover { background: var(--bg2); border-color: var(--fg2); }
.btn-deny:active { transform: scale(0.96); }

.model-picker-wrap {
  flex: 1 1 7em;
  max-width: max-content;
  display: inline-flex;
  align-items: center;
}

/* Recovery picker: here a pick is a retry of the failed turn, not a model
   change, and the picker says so before the user chooses. */
.model-picker-recovery {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.model-picker-recovery__title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--fg);
}

.model-picker-recovery__note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--fg2);
  line-height: 1.4;
}

/* The picker's footer: two compact label/control rows under the model list,
   then one note line. Labels share a column so the controls line up; a narrow
   sheet stacks each label over its control. */
.picker-footer-groups {
  container-type: inline-size;
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  align-items: center;
  column-gap: var(--space-3);
  row-gap: var(--space-2);
}

.thinking-levels,
.permission-modes {
  display: contents;
}

/* The narrow footer's Thinking control is the menu button; the wide one is
   the segmented row. Only one is ever rendered visible. */
.thinking-levels :deep(.thinking-levels__menu) {
  display: none;
}

@container (max-width: 420px) {
  .picker-footer-groups {
    grid-template-columns: minmax(0, 1fr);
    row-gap: var(--space-1);
  }
  .permission-modes > .thinking-levels__label {
    margin-top: var(--space-1);
  }
}

.permission-modes__note,
.permission-modes__unknown,
.permission-modes__status {
  grid-column: 1 / -1;
  margin: 0;
  color: var(--fg2);
  font-size: var(--text-xs);
  line-height: 1.3;
}

/* On a short or very narrow screen the note line gives its room to the list;
   the full rule stays the permission button's description. */
@media (max-height: 500px), (max-width: 260px) {
  .permission-modes__note {
    display: none;
  }
}

.thinking-levels__label {
  font-size: var(--text-sm);
  color: var(--fg2);
}

/* Segmented control, the same shape as Settings → Providers' thinking picker.
   One row at the popover width: segments keep their size and the row scrolls
   sideways rather than wrapping Max onto a second line. */
.thinking-levels__chips {
  display: flex;
  flex-wrap: nowrap;
  overflow-x: auto;
  max-width: 100%;
  min-width: 0;
  scrollbar-width: thin;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
}

.thinking-chip {
  display: inline-flex;
  align-items: center;
  /* With the track's padding and border the row is 40px, the model rows'
     height; 44px segments on touch. */
  min-height: 34px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: none;
  color: var(--fg2);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
  transition: background 120ms var(--ease), color 120ms var(--ease);
}

.thinking-levels__chips .thinking-chip {
  flex: 1 0 auto;
  justify-content: center;
}

.thinking-chip:hover:not(:disabled) {
  color: var(--fg);
}

.thinking-chip:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.thinking-chip:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.thinking-chip--active {
  background: var(--bg3);
  color: var(--fg);
  font-weight: 600;
}

@media (pointer: coarse) {
  .thinking-chip { min-height: var(--touch); }
}

/* After the segmented control's own rules, which it overrides. */
@container (max-width: 420px) {
  .thinking-levels__chips {
    display: none;
  }
  .thinking-levels :deep(.thinking-levels__menu) {
    display: flex;
  }
}

/* PaneHeader squares every header .btn-icon to 30px, which crushed this
   labelled button: the icon shrank to nothing and the word spilled out. The
   doubled class outranks that rule so the button sizes to icon + label. */
.chat-archive-btn.btn-icon {
  box-sizing: border-box;
  gap: var(--space-2);
  width: auto;
  height: 34px;
  min-width: 0;
  margin: 0;
  padding: 0 14px;
  white-space: nowrap;
}
.chat-archive-btn.btn-icon::before { inset: 0; }
.chat-archive-btn svg { flex-shrink: 0; }
/* Beside the header's Chat details opener Archive is icon-only and squares to
   the opener's 34px; coarse pointers get the touch minimum below. */
.chat-archive-btn--icon .chat-archive-label { display: none; }
.chat-archive-btn.btn-icon.chat-archive-btn--icon {
  padding: 0;
  min-width: 34px;
}
@media (pointer: coarse) {
  .chat-archive-btn { min-height: var(--touch); }
  .chat-archive-btn.btn-icon.chat-archive-btn--icon { min-width: var(--touch); }
}
/* Keep the project and unclamped name available in the title popover.
   Phones retain their sidebar trigger, project line and direct Archive. */
.chat-more { display: none; }
.current-chat-name { padding: var(--space-2); overflow-wrap: anywhere; }
.current-chat-name div { color: var(--fg2); font-size: var(--text-sm); }
@media (max-width: 767px) {
  .current-chat-name { display: none; }
}
@media (min-width: 768px) {
  @container chat-pane (width < 386px) {
    .chat-panel :deep(.pane-header) { padding-inline: var(--space-2); column-gap: 2px; }
    .chat-title-row :deep(.title-rail-item) { padding-inline: var(--space-1); }
    .chat-more { display: inline-flex; }
    .chat-panel .work-inspector-trigger--header,
    .chat-panel .chat-archive-btn,
    .chat-title-row :deep(.title-rail-item:not(.title-rail-item--activity) .title-rail-project) { display: none; }
    .chat-title-row :deep(.title-rail-item:not(.title-rail-item--activity) .title-rail-title) {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      white-space: normal;
      text-align: left;
      overflow-wrap: anywhere;
      font-size: calc(13px * var(--font-scale));
      line-height: min(1.25em, 22px);
    }
  }
}
@container chat-pane (width < 386px) {
  .chat-title-row .title-rail {
    --title-rail-pad-left: 0px;
    --title-rail-pad-right: 0px;
    --title-rail-item-align: flex-start;
  }
}
/* Reclaim only the gutter needed for five buttons and the surface insets. */
@container chat-pane (width < 316px) {
  .chat-panel { --page-gutter: clamp(6px, 50cqw - 108px, 32px); }
  @media (pointer: coarse), (max-width: 700px) {
    .chat-panel { --page-gutter: clamp(4px, 50cqw - 126px, 16px); }
  }
}
@media (max-width: 767px) {
  .chat-more { display: inline-flex; }
  .chat-panel .work-inspector-trigger--header { display: none; }
  .chat-title-row .title-rail {
    --title-rail-pad-left: 0px;
    --title-rail-pad-right: 0px;
    --title-rail-item-align: flex-start;
  }
  .chat-archive-btn.btn-icon {
    width: var(--touch);
    min-width: var(--touch);
    min-height: var(--touch);
    padding: 0;
    color: var(--fg2);
  }
  .chat-archive-btn:hover { color: var(--fg); }
  .chat-archive-label { display: none; }
}

/* The split — a pinned file beside the chat, or the terminal's tile: when
   the chat column is narrow, reclaim horizontal space from gutter padding so
   bubbles stay readable without extra scroll. */
@container chat-split (max-width: 560px) {
  .messages {
    padding: 8px var(--chat-bleed) 16px;
  }
  .message-wrap { width: 96%; max-width: 96%; }
  .message-wrap.assistant { width: 100%; max-width: 100%; }
}
@container chat-split (max-width: 400px) {
  .messages {
    padding: 6px var(--chat-bleed) 12px;
  }
  .message-wrap,
  .message-wrap.assistant { width: 100%; max-width: 100%; }
  .message { padding: 8px 10px; }
}

@media (max-width: 768px) {
  /* Keep the title header compact while preserving safe tap targets. */
  :deep(.pane-header) {
    padding-left: calc(12px + var(--safe-left));
    padding-right: calc(12px + var(--safe-right));
  }
  :deep(.header-title) { text-align: left; min-width: 0; }
  .header-left { min-width: 0; }
  /* Renaming keeps the layout it replaces: own row, same step as the title. */
  .title-input {
    flex: 1 1 100%;
    font-size: var(--text-base);
  }
  :deep(.header-actions) {
    flex-shrink: 0;
    gap: var(--space-2);
  }
  .message-wrap { width: 96%; max-width: 96%; }
  .message-wrap.assistant { width: 100%; max-width: 100%; }
  .message { padding: 10px 14px; }
  /* Keep every composer action at the shared touch-target minimum. The footer
     lock is the 61px minimum. The bottom padding matches the 16px side gutter,
     plus the platform's safe inset where it reports one (an installed app
     without viewport-fit=cover reports 0). */
  .input-bar {
    min-height: 61px;
    padding-top: 8px;
    padding-bottom: calc(16px + var(--safe-bottom));
  }
  /* Size the composer against the whole chat column, not the space left
     after its cards. If a long draft alone would exceed the column, let
     the textarea scroll inside the composer and keep its footer in view. */
  :global(:root.keyboard-open .chat-panel .input-bar) {
    max-height: 100%;
  }
  :global(:root.keyboard-open .chat-panel .composer-bar) {
    flex-shrink: 0;
  }
  /* The last transcript row sits 16px above the composer surface: this 8px
     plus the bar's 8px top padding. */
  .messages { padding-bottom: 8px; }
}

/* Chat comment selection trigger + composer */
/* Comment trigger pill. Shape and behaviour match the danger-red variant
 * used in FileViewerModal and PinnedFilePanel so the "Comment" affordance
 * looks the same regardless of where the user is in the app. */
/* Selection → "Comment": an inverted pill that reads as a tool, not an
   alert (it used to be the error red). */
.chat-comment-trigger {
  position: fixed;
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 0 10px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--bg);
  background: var(--fg);
  border: none;
  border-radius: 8px;
  cursor: pointer;
  box-shadow: 0 8px 20px rgb(0 0 0 / 25%);
  user-select: none;
}
.chat-comment-trigger:hover { background: color-mix(in srgb, var(--fg) 88%, var(--bg)); }
.chat-comment-trigger-icon { font-size: var(--text-sm); line-height: 1; }
@media (pointer: coarse) {
  .chat-comment-trigger { min-height: var(--touch); }
}

/* Messages container takes the full pane; comment surfaces are popovers. */
.chat-with-sidebar {
  flex: 1;
  position: relative;
  display: flex;
  min-height: 0;
  overflow: hidden;
  /* Its clip box reaches --chat-bleed past the text column (padded back), so the
     transcript's widened scroll box fits inside it instead of being cut at the column edge. */
  margin-inline: calc(-1 * var(--chat-bleed));
  padding-inline: var(--chat-bleed);
}
.chat-with-sidebar > .messages {
  flex: 1;
  min-width: 0;
}

/* Chat details as a drawer: the rail's own markup, over the chat on a pane
   too narrow to hold it beside a reading column. Full height, one scroll, the
   close button in its head; a bottom sheet on a phone. */
.chat-rail.chat-rail--drawer {
  position: absolute;
  z-index: 55;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(390px, 100%);
  /* The rail's flex-start would shrink an absolutely positioned box to its
     content; the drawer spans the pane. */
  align-self: stretch;
  max-height: none;
  margin: 0;
  border-width: 0 0 0 1px;
  border-color: var(--border-strong);
  border-radius: 0;
  box-shadow: -1rem 0 3rem rgb(0 0 0 / 28%);
  overscroll-behavior: contain;
  animation: chat-drawer-in 190ms var(--ease);
}
.chat-rail--drawer .chat-rail-head {
  position: sticky;
  top: -16px;
  z-index: 1;
  background: var(--bg2);
}
@keyframes chat-drawer-in {
  from { opacity: 0; transform: translateX(18px); }
  to { opacity: 1; transform: none; }
}
@media (max-width: 600px) {
  .chat-rail.chat-rail--drawer {
    top: auto;
    left: 0;
    width: 100%;
    max-height: min(76dvh, 680px);
    padding-bottom: calc(16px + var(--safe-bottom));
    border-width: 1px 0 0;
    border-radius: var(--radius-lg) var(--radius-lg) 0 0;
    box-shadow: 0 -1rem 3rem rgb(0 0 0 / 34%);
    animation-name: chat-drawer-sheet-in;
  }
  @keyframes chat-drawer-sheet-in {
    from { opacity: 0; transform: translateY(18px); }
    to { opacity: 1; transform: none; }
  }
}
@media (prefers-reduced-motion: reduce) {
  .chat-rail--drawer { animation: none; }
}
/* Inline text highlights inside message bubbles. Use :deep() because
 * highlight spans are inserted via DOM manipulation in applyHighlights()
 * and don't carry Vue's scoped attribute. */
:deep(.comment-highlight) {
  background: color-mix(in srgb, var(--accent2) 26%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--accent2) 70%, transparent);
  cursor: pointer;
  transition: background 0.15s;
  border-radius: 2px;
}
:deep(.comment-highlight:hover) {
  background: color-mix(in srgb, var(--accent2) 40%, transparent);
}
/* In-progress draft selection: the accent, so it reads as "being written". */
:deep(.comment-highlight[data-comment-id="__draft__"]) {
  background: color-mix(in srgb, var(--accent) 28%, transparent);
  border-bottom-color: color-mix(in srgb, var(--accent) 70%, transparent);
}
/* Brief flash when navigated to from a pending-comment chip. */
:deep(.comment-highlight--pulse) {
  animation: comment-pulse 1.1s var(--ease) 1;
}
@keyframes comment-pulse {
  0%   { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent2) 0%, transparent); }
  25%  { box-shadow: 0 0 0 5px color-mix(in srgb, var(--accent2) 30%, transparent); }
  100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent2) 0%, transparent); }
}
@media (prefers-reduced-motion: reduce) {
  :deep(.comment-highlight--pulse) { animation: none; }
}

</style>

<style scoped src="./chatTrace.css"></style>

<!-- The slash-command picker: the chat and Home's composer render the same
     listbox, and the @-mention picker shares its classes. -->
<style scoped src="./slashCommands.css"></style>

<!-- The openable dead link: a `file:` path rendered as a button the engine
     can act on. Shared with the file viewer and the pinned-file panel. -->
<style scoped src="./markdownDeadLink.css"></style>

<!-- The shared naming placeholder: the same bar the sidebar shows while the
     engine names a chat. -->
<style scoped src="./railMotion.css"></style>
