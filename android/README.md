# Ciaobot for Android

This is a Kotlin companion for the Ciaobot engine on your computer. Android
loads the engine's existing PWA. Pairing, server selection, Android sharing,
speech, notifications and home screen widgets run in the app.

## Build

Use JDK 17 or 21, Android SDK 37.1, build tools 36.0.0 and an up-to-date
Android System WebView with multi-profile support. Minimum Android version: 9.
Set `ANDROID_HOME` to the SDK directory. The offline speech build uses
Rustup, the Android NDK, Python 3, curl and sha256sum or shasum on Linux
or macOS. From `android/`:

```sh
rustup toolchain install 1.90.0 --profile minimal --target aarch64-linux-android,x86_64-linux-android
"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" 'ndk;28.2.13676358'
python3 scripts/phonon-assets.test.py
./gradlew testDebugUnitTest lintDebug assembleDebug
./gradlew installDebug
```

`phonon/build.sh` compiles the shared `mac/Phonon/src/lib.rs` CPU decoder
for arm64-v8a and x86_64. Gradle packages both libraries. On a dependency
change, review the generated notices for both targets before updating the
digest in `scripts/phonon-notices.py`. The model and voice use the same
pinned downloads and SHA-256 checks as iOS. They add roughly 65 MB of
assets plus a private, verified copy on first playback. No runtime model
download is needed. Run `./gradlew connectedDebugAndroidTest` only with
a fresh disposable emulator; `TobyTest` checks actual PCM, asset recovery
and cancellation followed by playback.

The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. For a Play
bundle use `./gradlew bundleRelease` and sign with the operator's upload key
outside the repository. The repository contains no Play credentials or keys.
The release steps are in `skills/ciao-release-android/`.

## Pairing and privacy

Open **Settings → Devices & access** on the computer. Scan the HTTPS QR
code with **Scan QR Code** or choose **Enter Address**. Confirm the address, connect, and sign in
through the PWA. The unauthenticated startup check refuses redirects. It
checks the endpoint shape; always verify the displayed hostname yourself.
The debug build also permits HTTP to `10.0.2.2` for a disposable emulator
fixture on the host. Release builds require HTTPS even on the LAN.

Each origin has a separate WebView profile, including different ports on
one host. The app reads only the `ciao_session` cookie for native requests;
it never copies passwords into app preferences. Forgetting a server drops
the cookie store and retires the profile. Android WebView permits deletion
of previously loaded profile data on the next process start.

Tap the server name in the Home header to switch computers and manage
notifications. Older engines show a separate server button above the page.
The app watches
events in the foreground. WorkManager checks for changes in the background
at a nominal 15-minute interval; Android can defer this. There is no
external push relay.

Native text follows **Settings → Interface language** like the iOS and Mac apps:
the page reports the choice, and Auto uses the phone's languages. `tr("…")`
(`Language.kt`) reads the shared catalogs in `../mac/Localization`; add new text
to all five. The widget picker and launcher shortcuts always follow the phone,
from `res/values-*`. `tests/test_native_strings.py` checks both.

Chats and Tasks show attention and review items first. On a full list tap the
heading or count to open the list, a row to open that item, or the time to
check just that widget. A second tap while Checking is ignored. Narrow or
short sizes keep a single item. Usage and Quick Actions retain their own
layouts. Each widget follows the active server, and Tasks and Usage its first
workspace, until the launcher's widget settings (`WidgetSettings.kt`) choose
others. A forgotten server asks for a new choice instead of showing another one.

Chats and Tasks retain the last successful scoped rows and time on failure,
with Retry. Signing out clears them. While a recent check confirms work, the
launcher runs the grid locally with a ViewFlipper; reduced motion uses a still
grid. A failed check suppresses Working immediately. A non-waking alarm asks
Android to redraw after 15 minutes with Last and without Working. Android may
delay the alarm and scheduled checks. No network requests drive animation.

**New chat**, **Voice** and **Dictate** create a chat in the
default project and open it inside the loaded page, so drafts survive. A tap
expires after 15 seconds, and each recording still asks for confirmation.

**Usage remaining** shows the accounts selected under **Settings → Appearance
& language → Home** and what OpenUsage last read for them, from
`/api/openusage/limits`. Its server and workspace settings are those of Usage.
Small sizes list percentages, medium ones add bars and large ones reset times;
accounts that do not fit whole are counted. A window whose reset has passed
shows no value. Android can delay background checks for hours, so an alarm
that does not wake the phone redraws the saved readings up to ten minutes
after one resets, and marks all of them out of date after an hour without an
answer. A failed check
or signing out removes the saved readings. Tapping opens the Usage page, or
the usage settings when there is nothing selected to show.

Quick Settings tiles (`QuickTiles.kt`) run the same actions on the active
server. Chats and Quick Actions also declare the lock screen category, for
devices whose lock screen hosts widgets.

Share text, links or files to Ciaobot, select a project and review before
sending. Dictation uses Android 12+ on-device recognition with confirmation
for each recording. On Android 13+, a missing language pack can be requested
from the system recognizer. Auto can use an installed regional variant of
the same language. After a download, tap the microphone again. The app never
switches to cloud recognition. Read Aloud and spoken replies use the bundled English
Phonon 31M Q8 model and Toby voice. Other languages, explicit Android output
and fallback before the first audio frame use an installed offline Android
voice. Auto detects the text language locally and uses the phone's language
for ambiguous text. Capture and playback stop in the background.
If dictation stops early, the page keeps the finished phrases as an unsent draft
and shows the reason. Cancel discards them.

### Optional speech models

On 64-bit Android 12+, Settings → Voice → Dictation offers two models:

- [Fluid Speech Pro by FluidVoice](https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx),
  int8, 801 MB, CC BY 4.0. It detects the language.
- Cohere Nano: [Cohere Transcribe 2.0 Nano](https://huggingface.co/Sporer/sherpa-onnx-cohere-transcribe-2.0-nano-int4),
  4-bit, 479 MB, Apache-2.0. It needs a language: Auto uses the phone's. Android's
  recognizer handles languages the model lacks. A phrase it hears nothing in is
  tried once more without the surrounding silence, which can hide a short word.

Long recordings are split at pauses, and silent parts are skipped. A pause is
sound below a tenth of the loudest moment so far, so soft voices are kept.

Each model is installed, selected and removed on its own; one installs at a
time. The app confirms device-wide changes and
downloads the pinned files directly over HTTPS. It verifies size and SHA-256
before installation and again before opening the decoder. Models live
in private storage excluded from backups. Keep the app open during installation;
if Android kills the process, retry the download. No speech data leaves the
device except the final transcript passed to the paired page.

The build downloads a checksum-pinned sherpa-onnx AAR. Only its Kotlin API
and the ARM64 and x86-64 JNI and ONNX Runtime libraries ship. AudioRecord
captures mono 16 kHz PCM after confirmation; the CPU decoder processes
chunks of up to 20 seconds. Unsupported explicit languages and startup
failures use Android's offline recognizer. Stop inserts the transcript.

The two small Cohere Nano graphs ship in `assets/nano`; only the weights and
tokens are downloaded. The published graphs crash ONNX Runtime on ARM64, so
`scripts/nano-graphs.py` lowers their `accuracy_level` to 1. Run it with
`uv run --no-config scripts/nano-graphs.py` and copy the printed digests to
`SpeechModel.kt`. Drop the patch when a newer runtime opens the originals.

To exercise the models on a disposable emulator, install the debug
and test APKs, grant RECORD_AUDIO and run `adb shell am instrument -w -e models fluid,nano
com.raffaelefarinaro.ciaobot.test/androidx.test.runner.AndroidJUnitRunner`.
This test downloads the listed models, checks transcription, opens the microphone,
switches engines, removes the models and checks cancellation. It logs times and
peak memory as `SpeechModelTest`; run one model at a time to compare memory.

## Device checks

Use a disposable installation and workspace. Never connect an emulator to
a production engine for these tests.

1. Check first launch, invalid QR, camera denial, invalid address, offline
   retry and an untrusted certificate. Verify a valid QR only fills the field.
2. Pair two servers, sign in separately and switch between them. Check
   Back, rotation, keyboard insets, file attachments, external links,
   relaunch and Forget. Check that the other session survives.
3. Share text and a file. Cancel once and verify there is no new chat.
   Send once and verify the selected project, attachment and chat link.
   On Android 9 to 11, check that taps do nothing while another app draws over it.
4. Check microphone denial, a missing language, dictation across a pause,
   foreground playback, and interruption on background or server switch.
5. Enable notifications, open a result and check the widget destinations.
   Add all five widgets, resize them, switch light and dark, and try each
   Quick Action with the app closed and open. Give one widget another server
   and workspace, then forget that server. Add the three Quick Settings tiles
   and tap one while the phone is locked with a PIN. Stop the server and check the
   offline states. In Usage remaining, turn usage off and on again, select no
   accounts, and check where a tap leads. Sign out, then verify no widget displays private data.

`WidgetViewsTest` draws every widget at each size in light, dark and large
text, fails when a row is cut off, and leaves PNGs in the app's external
`files/widgets` directory. After a visual change, replace the picker previews
in `res/drawable-nodpi` and `res/drawable-night-nodpi` from those PNGs.
