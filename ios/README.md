# Ciaobot for iPhone and iPad

A native companion for a Ciaobot engine running on your computer. The app is the
existing PWA in a `WKWebView`, with native code only where the web can't reach:
pairing, several servers, notifications, widgets, the share
sheet, Siri/Shortcuts and haptics.

## Build and run

Needs Xcode, [XcodeGen](https://github.com/yonaskolb/XcodeGen) and iOS 18+.
For physical devices install stable Rust and run `rustup target add aarch64-apple-ios`.
The app target builds the shared `../mac/Phonon` CPU decoder and bundles the
SHA-256-verified Gradium Phonon 31M Q8 model and Toby voice (about 65 MB).
The first build needs network access. English replies and Listen work offline,
starting with the first sentence and streaming 80 ms buffers ahead of playback.
If assets are missing or damaged, the app checks its cache and tries the pinned
downloads before falling back to Apple speech. Simulator and other languages
use Apple speech.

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

### Optional local Fluid Speech Pro

For a development build already installed on a paired device, copy the Mac's
[Fluid Speech Pro by FluidVoice](https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-coreml)
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) model with the app closed:

```bash
cd ios
xcrun devicectl list devices
python3 provision-fluid.py DEVICE_ID
python3 provision-fluid.py DEVICE_ID --boosting  # optional Parakeet CTC 110M
xcodebuild test -scheme Ciaobot -destination 'id=DEVICE_ID' TEST_FLUID_SPEECH=YES \
  -only-testing:CiaobotTests/VoiceTests/testInstalledFluidSpeechPro
```

The script stages only files from the Mac SHA-256 manifest (including the
license and notice), verifies them and copies about 630 MB into the app's
`Library/Application Support/Ciaobot/FluidSpeechPro/fluid-speech-pro-coreml/`.
Use `--bundle-id` for a custom development identifier. The script and app
never download this model. It is outside the app bundle. Relaunch the app
after provisioning. The optional test generates a local spoken fixture and
checks Core ML inference and alias substitution without using the microphone.

`--boosting` verifies and copies just the [Parakeet CTC 110M](https://huggingface.co/FluidInference/parakeet-ctc-110m-coreml)
files to `Library/Application Support/FluidAudio/Models/parakeet-ctc-110m-coreml/`.
To provision at build time instead, select the physical device, with the
development app already installed, and pass `PROVISION_FLUID_SPEECH=YES`
and/or `PROVISION_VOICE_BOOSTING=YES` to `xcodebuild`. Both default to off.
Use a Release build for vocabulary boosting: the pinned FluidAudio debug
rescorer logs vocabulary and transcript text, so the shared recognizer
disables rescoring in Debug.

## How it works

- **On-device recognition.** Standard listens prefer Apple SpeechAnalyzer
  on iOS 26+ with installed language assets, otherwise the legacy on-device
  recognizer. Playback interruption monitoring uses the legacy recognizer.
  With local models, the main frame receives `ciaoFluidSpeechPro` and
  `ciaoVoiceTextProcessing` at document start. A `listen` request with
  `recognizer: "fluid"` retains one turn of mono audio for the final transcript while
  Apple supplies live captions. `aliases` accepts up to 64 string pairs of
  at most 100 characters per key and value. When CTC is available,
  `ciaoVoiceBoosting` enables `vocabulary` (up to 128 nonempty strings,
  100 characters each) for that turn in automatic or English mode. Explicit
  non-English languages still use aliases. An intentional spoken deletion
  emits `cleared`. Unsupported languages, missing models, empty raw results,
  inference errors or a 15-second timeout fall back to Apple when possible.
- **Voice and dictation.** After the first words, the native bridge sends
  `ciao-voice` events with `{id, type: "silence", text: "3350"}`. `text` is
  the remaining milliseconds whenever the deadline changes, or `"0"` to clear
  it. The page waits 350 ms after the last renewal, then shows a three-second countdown.
  Pressing sends `{op: "extend", id}` every 800 ms while held. Each extension
  resets the 3.35-second pause without starting the mic.
  Speech at or above −54 dBFS renews the countdown while recognition catches
  up, for at most six seconds after new words or an extension.
  An early Apple final commits one phrase and starts a fresh on-device task
  on the same input tap, including after a playback interruption. With segment
  timings, up to 800 ms of audio after the last word can carry across the
  switch. The operation ID, countdown and original 60-second recording cap
  survive the switch. Manual finish and expiry stop capture and drain the
  last task; a silent replacement keeps the earlier words.
- **Pairing.** Scan the QR code in Settings → Devices (or
  type it). The app checks `/api/startup-status`, saves the origin, and the PWA's
  own login page signs you in. Plain HTTP only works for local-network addresses
  (ATS); use the Tailscale HTTPS address away from home.
- **One sign-in, shared.** Each server has its own website data store. When the
  web view gets the `ciao_session` cookie, the app copies it into the App Group
  keychain, so widgets, the share extension and intents use the same session. No
  password or other credential is stored. A 401 clears it.
- **Events.** While the app is active it keeps `/ws/events` open per server
  (cookie + same-origin `Origin`), like the Mac tray: it refreshes widgets, posts
  notifications for chats you are not looking at (Reply from the banner sends a
  prompt; a pending question opens the chat), and plays haptics for the chat on
  screen. iOS gives about 30 s after you leave; after that a background refresh
  (iOS decides when, roughly every 15+ min) catches up on chats needing you.
- **No banner for a confirmed on-screen result.** The active, uncovered page of the notification’s server must confirm a visible toast for the same event ID within 500 ms. Needs-you notices always retain system delivery. Another workspace, another server, a covered or loading page, navigation, and a missing reply also keep the system notification. The icon badge still comes from the chat feed.
- **Widgets.** Chats and Tasks share a transparent C mark, a trailing server label and workspace colour dots. Medium and large Chats widgets fit whole rows between the header and footer. Edit Tasks to choose a server and pick one of its workspaces. Tap a task to open it or New task to compose on its board. On small widgets the whole surface opens the first task (or a new draft on an empty board). Home Screen (small/medium/large) and Lock Screen (inline,
  circular, rectangular) use the app's own tiers, words and glyphs — needs you,
  unread, working, earlier, with the sidebar's alert triangle, unread eye and
  still working grid — from `GET /api/menubar-chats` with the shared session.
  They show the age of the data when the server can't be reached. The live
  event stream asks WidgetKit for a reload on chat and task changes, coalesced
  to one a second; iOS may still defer it, and in the background the widget
  refreshes when the system runs the background task. Plus a Control Center
  "New chat" button.
- **Share extension.** Text, links, photos and files (≤ 50 MB each, 10 items) go
  to a new chat in the project you pick: images through `/images`, other files
  through `/attachments` and referenced as `ciao-drop:` refs in the prompt.
  Images are fitted to the engine's image contract on the phone: a PNG, JPEG,
  GIF or WebP up to 10 MB goes as is; HEIC, other formats and anything larger
  is redrawn upright as a JPEG of at most 2048 px. An item that can't be read
  shows a warning row and blocks Send until you swipe it away, and a file the
  engine refuses fails the send with its name (Send again reuses the chat).
  Nothing is sent without something you shared.
- **Web side.** The page sees `window.ciaobotNative = { platform: 'ios', haptic }`;
  `isIosClient()` hides the browser install and Web Push guidance, and
  `nativeHaptic()` asks for haptics: a tap on send, success on a confirm or an
  archive (warning when the confirm is destructive), the error haptic or a soft
  tap when a toast shows, and a selection tick on every button press
  (`installTapHaptics()`; opt a control out with `data-haptic="none"`). One
  gesture plays one haptic: a repeat or trailing tick within 350 ms is dropped.

## Not yet

- **Push (APNs).** Banners while the app is suspended
  need the engine to send APNs pushes: your own key in the engine for now, a relay
  for a public release.
- **Apple Watch.** Notifications mirror to the Watch already; a complication
  needs a watchOS target.
