# Ciaobot for Android

This is a Kotlin companion for the Ciaobot engine on your computer. Android
loads the engine's existing PWA. Pairing, server selection, Android sharing,
speech, notifications and home screen widgets run in the app.

## Build

Use JDK 17 or 21, Android SDK 36, build tools 35.0.0 and an up-to-date
Android System WebView with multi-profile support. Minimum Android version: 9.
Set `ANDROID_HOME` to the SDK directory. From `android/`:

```sh
./gradlew testDebugUnitTest lintDebug assembleDebug
./gradlew installDebug
```

The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. For a Play
bundle use `./gradlew bundleRelease` and sign with the operator's upload key
outside the repository. The repository contains no Play credentials or keys.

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

Chats, Tasks, Usage and Quick Actions widgets match the iOS widgets' tiers,
words, glyphs and workspace colours at small, medium and large sizes. They
follow the active server; Tasks and Usage use its first workspace. Offline,
Chats keeps its last list without a Working state and shows its age. Signing
out clears it. **New chat**, **Voice** and **Dictate** create a chat in the
default project and open it inside the loaded page, so drafts survive. A tap
expires after 15 seconds, and each recording still asks for confirmation.

Share text, links or files to Ciaobot, select a project and review before
sending. Dictation uses Android 12+ on-device recognition with confirmation
for each recording. Speech playback selects an installed offline Android
voice. Capture and playback stop in the background.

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
4. Check microphone denial, a missing language, dictation across a pause,
   foreground playback, and interruption on background or server switch.
5. Enable notifications, open a result and check the widget destinations.
   Add all four widgets, resize them, switch light and dark, and try each
   Quick Action with the app closed and open. Stop the server and check the
   offline states. Sign out, then verify no widget displays private data.

`WidgetViewsTest` draws every widget at each size in light, dark and large
text, fails when a row is cut off, and leaves PNGs in the app's external
`files/widgets` directory. After a visual change, replace the picker previews
in `res/drawable-nodpi` and `res/drawable-night-nodpi` from those PNGs.
