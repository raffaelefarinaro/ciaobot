# Ciaobot for iPhone and iPad

A native companion for a Ciaobot engine running on your computer. The app is the
existing PWA in a `WKWebView`, with native code only where the web can't reach:
pairing, several servers, notifications, widgets, the share
sheet, Siri/Shortcuts and haptics.

## Build and run

Needs Xcode 26 or newer, [XcodeGen](https://github.com/yonaskolb/XcodeGen) and iOS 18+.
Use Xcode's default Swift package checkout location inside DerivedData so the
app build can copy FluidAudio and its dependencies' notices into `ThirdPartyLicenses`.
For physical devices install stable Rust and run `rustup target add aarch64-apple-ios`.
The app target builds the shared `../mac/Phonon` CPU decoder and bundles the
SHA-256-verified Gradium Phonon 31M Q8 model and Toby voice (about 65 MB).
The device build checks and installs [Rust dependency notices](../mac/Phonon/RustNotices.txt)
in `Ciaobot.app/ThirdPartyLicenses/RustNotices.txt` using the shared
[Phonon packaging script](../mac/docs/reference.md#phonon-dependency-notices).
Simulator builds skip the decoder and its notices.
The first build needs network access. English replies and Listen work offline,
starting with the first sentence and streaming 80 ms buffers ahead of playback.
To add playback voices or dictation, install the model in Settings → Voice on
the Mac first. Connect the iPhone to that Mac over HTTPS (including Tailscale),
sign in, then open Settings → Voice on the phone and confirm the copy.
The phone checks the files against its own catalog. Installed models are shared
across servers on this device and usable without a connection for inference.
After copying Phonon 4.5M, choose one of its built-in voices in **Voice**.
The phone remembers the choice independently of the Mac until you remove the model.
Removing a phone copy leaves the Mac copy intact. The phone never fetches
weights from vendors or sends audio or text to the Mac for speech processing.
Apple speech is available when a local voice is unavailable.

```bash
cd ios
xcodegen generate            # writes Ciaobot.xcodeproj from project.yml
open Ciaobot.xcodeproj       # pick your iPhone, Run
```

Signing is automatic with team `AXBFS96Y9F`; the bundle ids are
`com.raffaelefarinaro.ciaobot` (+ `.widgets`, `.share`) and the App Group is
`group.com.raffaelefarinaro.ciaobot`. Change them in `project.yml`.

Simulator checks (Debug only): `-CiaobotDebugServer http://localhost:18600`
saves a server, `-CiaobotDebugPath /chat/<id>` opens a page on it, and
`-CiaobotDebugSkipNotificationPrompt YES` keeps the permission alert away from
screenshots. Tests: `xcodebuild test -scheme Ciaobot -destination 'platform=iOS Simulator,name=iPhone 16 Pro'`.

## How it works

- **On-device recognition.** `{op: "listen", id, language}` requires exactly one of
  `manual: true` (a voice conversation turn) or `continuous: true` (standalone
  dictation); requests with neither or both are rejected. It uses the chosen
  dictation engine (the selected downloaded model when available and supported, otherwise Apple) and the
  selected language (`auto` uses the device locale for Apple). On iOS 26+, Apple
  recognition uses SpeechAnalyzer with an installed language model. Only
  microphone permission is required. If the model is unavailable, listening
  reports the affected locale and asks you to choose an installed language. On
  iOS 18–25, Apple's legacy recognizer requires on-device recognition and Speech
  Recognition permission, so the app retains `NSSpeechRecognitionUsageDescription`
  for those versions. Playback never prompts.
- **Trusted activation.** Microphone capture requires a genuine gesture in
  the paired main frame (observed in an isolated WebKit content world) or an
  authenticated foreground Voice or Dictate AppIntent. A URL never grants
  microphone access. Home's trusted **Start voice mode** tap can cross one
  same-document transition to a paired chat for a manual turn. Navigation
  does not extend the tap's one-second lifetime. The intent grants one matching `listen` on the newly
  created chat for one second, after the visible composer is ready. Voice starts
  a manual voice conversation (`manual: true`); Dictate starts standalone
  dictation (`continuous: true`). Interruption during microphone preparation
  cancels the widget start. With `window.ciaoVoiceTurns`, a nonempty final from
  a manual turn in an active conversation allows one more manual recording
  within 30 minutes. Dictation never grants another listen. `cancel`, ending the
  conversation, leaving the page or backgrounding the app clears the follow-up.
- **App Store reviews.** After replies viewed on three different days, returning
  from a completed chat to an idle Home screen can trigger a StoreKit request.
  Allow one attempt per app version, at least 180 days apart. The counts and
  dates stay on the device. Apple suppresses the prompt in TestFlight.
- **Foreground voice.** `{op: "conversation", active: true}` keeps the screen
  awake between turns, including while waiting for a reply. Send `active: false`
  on close. Capture and playback (including Listen) also keep the screen awake.
  Backgrounding, navigating away, or an audio error releases the hold. Playback
  failures report `error` rather than `end`.
- **Background playback.** With `window.ciaoBackgroundPlayback`, an audible
  Listen or voice reply can finish while the app is backgrounded or locked.
  Microphone capture and follow-up grants stop on background.
  A message that has never started ends without starting audio. Paused playback
  ends too, except for standalone Listen with system controls. Include the
  rest of the message in `speak` as `remaining: string[]` (up to 2,000 UTF-16
  units per chunk), optionally with matching `remainingPhrases: string[][]`.
  A finalized streaming tail can use `{op: "appendSpeech", id, remaining}`
  while the same request is playing in the foreground. Each transition emits
  `chunk`, resets phrase indices, and keeps the original ID. The batch emits
  one `end`, `stopped` or `error`. Hidden pages receive pending transitions
  and completion when the same document becomes visible again.
- **Listen highlighting.** When `window.ciaoVoicePhrases` is true, standalone
  `speak` can include `phrases`, nonempty
  strings joined by one space to reproduce `text` exactly (up to 2,000 UTF-16
  units). The bridge sends `{id, type: "phrase", text: "0"}` with the zero-based
  index as each phrase reaches playback. Missing or invalid metadata uses
  whole-text playback without phrase events.
- **Listen controls.** With `window.ciaoVoicePause` set to true, send
  `{op: "pause", id}` or `{op: "resume", id}` using the current `speak` ID.
  Pause holds the player and phrase highlights even while audio loads. Stop
  discards the queue.
  When `window.ciaoIOSPlaybackControls` is true, add `standalone: true` to
  `speak` for Listen only, outside a conversation and without `monitor`.
  Listen then follows chat switches within the paired document. Once playback
  starts, pausing preserves the queue through screen lock. Lock Screen and
  Control Center use Now Playing with the title **Ciaobot** and playback rate
  only. The app handles play, pause, toggle and stop; iOS chooses which
  buttons to show. `ciao-voice` reports `paused`, `resumed` and `stopped` with
  the original `id`. Stop never advances the queue. Reloading the document,
  changing servers or signing out clears playback and its controls.
- **Standalone dictation.** Add `continuous: true` to `listen` to record across
  pauses and recognition segments without a silence deadline or 60-second cap.
  Wait for `recording` after `preparing` before speaking.
  Send `{op: "finish", id}` to collect the transcript or `{op: "cancel", id}` to discard.
  On a physical iPhone or iPad, Settings → Voice lets you copy from your Mac or remove
  [Fluid Speech Pro by FluidVoice](https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-coreml)
  (about 652 MB, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) or
  [Cohere Nano](https://huggingface.co/FluidVoice-Labs/cohere-transcribe-2.0-nano-coreml-8bit) (about 532 MB, Apache 2.0, 14 languages).
  A verified copy is selected, and each model is removed on its own. What follows
  about Fluid applies to both. Existing installations keep using Fluid until
  you choose **Apple Dictation**. Switch between the two in Settings → Voice
  without deleting the model. The choice persists across restarts for all
  servers on this device. Removing Fluid resets dictation to Apple.
  When the app opens or returns to the foreground, it starts loading the selected,
  verified Fluid model locally. Installing or selecting Fluid also starts a load.
  The first load of Cohere Nano after installing it can take over a minute, while
  the system prepares it for the Neural Engine; until then recordings use Apple.
  When Nano hears nothing in a recording, it is tried once more without the
  surrounding silence, which can hide a single short word.
  This uses neither the microphone nor the network. After microphone permission,
  capture waits up to two seconds for the Fluid decoder, sharing
  any pending load. If it takes longer, that recording uses Apple on-device
  recognition. A late Fluid result cannot start or switch the recording.
  Each recording gets its own decoder. A memory warning drops the
  cached weights, so the next recording may spend longer in `preparing`.
  Fluid needs only microphone permission;
  `auto` detects any of its 25 languages. Audio stays in memory on the device.
  Both engines send microphone levels while recording. Apple keeps its incremental
  recognition results on device; no partial captions are sent to the page. After
  Stop the page receives one final transcript to insert at the saved caret. If
  Apple takes longer than eight seconds to finalize, the app reports an error
  instead of keeping capture open. The eight-second timeout does not apply to
  Fluid. Finish a Fluid recording before 30 minutes to stay within the audio
  buffer limit. Unsupported languages, missing models, initialization failures
  and Simulator use Apple on-device recognition. A failure after capture starts
  reports an error without replaying audio. A `recording` event of either downloaded
  model includes `text: "fluid"`. After Stop, switching apps releases microphone access and
  clears activation. The finished take stays in memory and returns only to the
  same visible page. If iOS interrupts inference, the app retries locally once on
  return. Cancel, navigation and server changes discard the take. Force-quitting
  the app also loses it.
- **Send automatically (experimental).** The app bundles the same pinned Silero
  and Smart Turn Core ML models as the Mac via `mac/scripts/voice-endpoint.sh`.
  With `window.ciaoVoiceAutoSend` and the preference enabled, `manual: true`
  plus `autoSend: true` requests foreground detection on the existing audio tap.
  `endpoint` starts a short grace period in the page. `endpointConfirmed`
  requires 1.28 seconds of further quiet. `continued` or **Keep listening**
  cancels the send. `endpointFailed` restores manual control.
  Apple can emit `hypothesis` text to guard against
  incomplete phrases; Fluid supplies only final text. The page still requests
  `finish` and checks the final transcript before sending. Playback never
  monitors the microphone. Phonon shortens trailing silence per synthesis prompt.
- **Manual conversation turns.** The page sees `window.ciaoManualVoice = true` and
  voice mode adds `manual: true` to `listen` by default. The turn uses the chosen
  dictation engine (Fluid or Apple), sends no partial captions or deadlines and
  has no 60-second cap. It waits for `finish` and returns only `final` or `error`.
  With `window.ciaoVoiceTurns`, a
  nonempty final allows one more `manual` recording within 30 minutes, so the page can
  reopen the microphone after the answer. `cancel`, ending the conversation and any
  reset revoke it. In the background the listen is refused and the page offers
  **Resume**. Pressing a `data-voice-hold` button counts as a tap when the finger goes
  down, so holding records and releasing sends. `manual` and `continuous` cannot be combined.
  On iOS 18–25, an early final commits one phrase and starts a fresh task on the
  same input tap. With segment timings, up to 800 ms of audio after the last word
  can carry across the switch. Finish stops capture and drains the last task; a
  silent replacement keeps the earlier words.
- **Pairing.** Scan the QR code in Settings → Devices & access (or
  type it). The app checks `/api/startup-status`, saves the origin, and the PWA's
  own login page signs you in. Plain HTTP only works for local-network addresses
  (ATS); use the Tailscale HTTPS address away from home.
- **Download Anyway.** Tap the oversized HTML viewer's link to save the original
  `.html` or `.htm` in Files. An isolated main-frame listener checks for a real
  click. The active server's web view streams the attachment to a temporary
  directory using its existing session. Redirects are refused. Saving, cancelling,
  changing routes, losing or replacing the sign-in cookie, or a transfer error
  clears the temporary copy. The app rechecks the session before opening Files.
- **Settings → Server downloads.** The same isolated listener catches
  `a[download]` links with same-origin `blob:` URLs on `/settings/advanced`,
  currently the encrypted `ciaobot-backup*.ciaobak` and sanitized
  `ciaobot-server-health-*.json` files. It requires the paired, signed-in
  settings page, a safe basename, and a matching MIME type, then downloads to a
  temporary directory and opens the Files save picker. Cancelling, navigating,
  losing or replacing the session, or a failed download removes the temporary
  copy. Keep the blob URL alive long enough for the native download to start.
- **One sign-in, shared.** Each server has its own website data store. When the
  web view gets the `ciao_session` cookie, the app copies it into the App Group
  keychain, so widgets, the share extension and intents use the same session.
  A 401 clears it.
- **Biometric sign-in.** After password sign-in over HTTPS, opt in to Face ID
  or Touch ID for this pairing. A separate app-only Keychain item requires
  the current biometric set and never syncs. After 90 days the grant expires;
  the next sign-in requires the password again. Only the session cookie enters
  WebKit. The app never saves the password. Removing the server or disabling
  sign-in deletes the item locally and attempts server revocation. Change the
  server password to invalidate credentials across devices.
- **Servers → App security** also offers a separate app lock. Unlock with
  device authentication on launch and after the chosen time in the background.
  This covers the app window, not widgets, notifications or extensions.
- **Events.** While the app is active it keeps `/ws/events` open per server
  (cookie + same-origin `Origin`), like the Mac tray: it refreshes widgets, posts
  notifications for chats you are not looking at (Reply from the banner sends a
  prompt; a pending question opens the chat), and plays haptics for the chat on
  screen. iOS gives about 30 s after you leave; after that a background refresh
  (iOS decides when, roughly every 15+ min) catches up on chats needing you.
- **Server health alerts.** When the engine enables alerts, a `server_health_alert`
  event on `/ws/events` or an active incident from `GET /api/server/alerts` during
  foreground catch-up or background refresh posts a native notification with the
  engine's generic title and body. It respects the notification preference, is
  deduplicated per server and event ID across launches, and tapping it selects
  that notification's server and opens `/settings/advanced`.
- **Notification settings.** `await window.ciaobotNative.notifications(action)`
  accepts `status`, `enable`, `disable` or `openSettings` from the paired main
  frame. Changes and opening Settings require the active, visible server, a
  current signed-in session and confirmation in a native alert. Cancelling
  returns the unchanged status. The result is `off` for
  a local opt-out, otherwise `on` (including provisional permission), `denied`,
  `notDetermined` or `unavailable` if the operation cannot be performed.
  `enable` can prompt; `openSettings` opens the app’s iOS notification settings.
  Read `status` again on return. The preference defaults to enabled for existing
  and new installs and covers every server on this device. Disabling clears
  queued and delivered notifications and the icon badge; in-app toasts and widgets continue.
- **Foreground replies.** With notifications enabled, the active, uncovered page of the notification’s server has 500 ms to confirm delivery. Ordinary replies appear in the conversation or as unread activity. Engine notices and failures require a visible toast for the same event ID. Needs-you notices always retain system delivery. Another workspace, another server, a covered or loading page, navigation, and a missing reply also keep the system notification. The icon badge still comes from the chat feed.
- **Widgets.** Medium Chats and Tasks show up to two rows with a project and
  status. Tap the time to refresh, the heading to open the list, or a row to
  open that item. Edit Tasks to choose a server and pick one of its workspaces.
  Tap New task to compose on its board. On small widgets the whole surface
  opens the first task (or a new draft on an empty board). Home Screen chats
  (small/medium/large) and Lock Screen chats (inline,
  circular, rectangular) use the app's own tiers, words and glyphs — needs you,
  unread, working, earlier, with the sidebar's alert triangle, unread eye and
  still working grid — from `GET /api/menubar-chats` with the shared session.
  A successful refresh replaces cached Working flags with the server's current
  list, preserving live updates received during the request. Offline, widgets
  retain saved rows for the same server and board without a live Working mark.
  The event stream groups changes within half a second. Providers request
  another check after five minutes during active work or 15 minutes otherwise.
  iOS controls delivery. A timeline entry retires Working after 15 minutes
  without confirmation. WidgetKit can animate status changes briefly; no
  timer or background fetch drives the glyph.
- **Usage.** Edit the Home Screen widget to choose a server and workspace.
  The default is the server's first workspace. Small shows messages sent and
  chats opened today. Medium adds completed tasks and daily averages over
  the preceding 30 days. Large also shows archived chats and projects worked
  on. The signed-in `/api/stats` request uses the server's local day. WidgetKit
  decides when to honour the 15-minute refresh request. Figures expire
  after 30 minutes or at device midnight, whichever comes first. Preview all sizes
  with `-CiaobotDebugWidgets YES -CiaobotDebugUsage YES` in Debug.
- **Usage remaining.** A separate Home Screen widget for what is left in the
  OpenUsage accounts chosen for a workspace, from `GET /api/openusage/limits`.
  It takes the same server and workspace choice as Usage. Small shows
  percentages, medium adds bars and large adds reset times. Each size keeps as
  many whole accounts as fit and counts the rest as "+N more". 10% or less is
  Low, in red with the word or a dotted underline. A window past its reset
  shows "—". An account is marked **Out of date**, with its age, when
  OpenUsage says so, when a window has reset, or when the widget has gone an
  hour without a refresh; after 24 hours the figures go. A failed refresh shows
  **Usage unavailable** instead of old figures. A tap opens `/widget/usage`, or
  `/widget/usage/settings` when usage is off or no account is chosen, so the
  page switches to the widget's workspace first. Preview all sizes with
  `-CiaobotDebugWidgets YES -CiaobotDebugUsageRemaining example` in Debug
  (also `many`, `low`, `stale` or a message such as `notConnected`).
- **Mac gallery.** The iPhone widgets mark Mac placement as disfavored so
  macOS can list them under Other. Choose the native Mac widgets for the
  Mac's server and Quick Actions. WidgetKit controls gallery grouping.
- **Quick Actions.** Add the small Home Screen widget and optionally edit it to
  choose a server. Each row targets the displayed server. Add the three controls
  individually to the Lock Screen or Control Center to use the app's selected
  server. **New chat** focuses a blank composer, **Voice** starts a voice
  conversation and **Dictate** records an editable draft without sending it.
  Each opens a fresh chat in the default project. A loaded app navigates in
  place via `window.__ciaobotOpenQuickChat(chatId)` to preserve unsent Home
  text and staged files. A missing or failed hook or a failed creation never
  triggers a reload. Only a cold start needs a full navigation. If the origin
  has already committed, the app waits for it to finish loading and register
  the router hook. Leaving that page cancels the pending launch.
  The app waits up to 15 seconds for the exact chat route and
  `window.__ciaobotQuickActionsReady === true` before
  sending `ciaobot-quick-action` with `detail.action` set to `chat`, `voice` or
  `dictate`. A cold-start intent retains its original deadline. A successful
  creation after that deadline still opens the chat, without microphone access.
  Preview both appearances with `-CiaobotDebugWidgets YES` in Debug.
- **Share extension.** Text, links, photos and files (≤ 50 MB each, 10 items) go
  to a new chat in the project you pick: images through `/images`, other files
  through `/attachments` and referenced as `ciao-drop:` refs in the prompt.
  Images are fitted to the engine's image contract on the phone: a PNG, JPEG,
  GIF or WebP up to 10 MB goes as is; HEIC, other formats and anything larger
  is redrawn upright as a JPEG of at most 2048 px. An item that can't be read
  shows a warning row and blocks Send until you swipe it away, and a file the
  engine refuses fails the send with its name (Send again reuses the chat).
  Nothing is sent without something you shared.
- **Server switcher.** Tap the saved server name at the top center of Home to
  open the native switcher. `await window.ciaobotNative.serverLabel()` reads the
  current `Server.label` for the paired web view. Only its matching main-frame
  origin can read the name. After a rename, that window receives a
  `ciaobot-native-server` event and can read the label again. The PWA marks its
  layout with `data-ios-home-switcher` on every route. When the marker is
  absent, older pages get a centered native button above the web view.
- **Web side.** The page sees `window.ciaobotNative = { platform: 'ios', haptic, switchServer, serverLabel, notifications }`;
  `isIosClient()` hides the browser install and Web Push guidance, and
  `nativeHaptic()` asks for haptics: a tap on send, success on a confirm or an
  archive (warning when the confirm is destructive), the error haptic or a soft
  tap when a toast shows, and a selection tick on every button press
  (`installTapHaptics()`; opt a control out with `data-haptic="none"`). One
  gesture plays one haptic: a repeat or trailing tick within 350 ms is dropped.

## Native text and language

Native screens, notifications, widgets and the Share sheet use the language
chosen in the PWA (Settings → Interface language), else the device's. The page
reports it through `ciaobotLanguage`; `AppModel.language` then redraws the
native screens without touching the web views and registers the notification
categories again.

- Write text as `tr("English text", ["name": value])`, never as a SwiftUI
  literal: `Text("…")` follows the device's language. Call `tr` when drawing.
  Keep a reason (`PageFailure`), not its words, in state that outlives a screen.
- Translations are in `../mac/Localization`, shared with the Mac app: the
  English text is the key, with the same keys in all five languages.
- iOS looks up Siri and Shortcuts text itself, in the device's language: titles,
  descriptions, parameter summaries (`Ask Ciaobot ${message}`) and dialogs
  (`Sent to %@.`) in `Localizable.strings`, phrases in `App/*.lproj/AppShortcuts.strings`,
  permission prompts in `App/*.lproj/InfoPlist.strings`.
- Chat titles and prompts the app writes stay in English: they go to the
  engine. So does `Preparing Phonon…`, which the page matches.

`python -m pytest tests/test_native_strings.py` from the repository root finds
missing translations. To look at a language in the Simulator, launch with
`-AppleLanguages "(de)"`.

## Not yet

- **Push (APNs).** Banners while the app is suspended
  need the engine to send APNs pushes: your own key in the engine for now, a relay
  for a public release.
- **Apple Watch.** Notifications mirror to the Watch already; a complication
  needs a watchOS target.
