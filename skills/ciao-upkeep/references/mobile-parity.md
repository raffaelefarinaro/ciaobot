# iPhone and Android parity

Used by `/ciao-upkeep` § 7. Compared from code on 2027-01-01 (iOS 1.4.0, Android
0.1.3), not on devices. The PWA is the same in both apps, so only native
features are listed. Replace a row when it changes; do not add history.

**Same** works on both. **Platform** cannot match, with the reason. **Gap** is
missing in one app and needs an issue or a recorded decision.

| Feature | iPhone | Android | Status |
|---|---|---|---|
| Pair by QR or address, several servers, switcher on Home | yes | yes | Same |
| Interface language in native screens | yes | yes | Same |
| Chats, Tasks, Usage and Quick Actions widgets, per server and workspace | yes | yes | Same |
| Usage remaining widget (OpenUsage), per server and workspace | yes; after 24 hours without a refresh it drops the figures | yes; shows the server name on the small size too | Same |
| New chat, Voice and Dictate system controls | Control Center, Lock Screen | Quick Settings tiles | Same |
| Share text, links and files to a project | yes | yes | Same |
| Haptics | yes | yes | Same |
| Live events in the app, periodic checks in the background | yes | yes | Same |
| Fluid Speech Pro and Cohere Nano dictation | copied from the Mac | downloaded from Hugging Face | Same result, different source |
| Lock Screen widgets | yes | only where the device hosts them | Platform |
| Tasks and Servers from the app icon | no | launcher shortcuts | Gap (iPhone) |
| Siri, Shortcuts or assistant actions | Ask Ciaobot, open chat, new chat | no | Gap (Android) |
| Reply from a notification | yes | no | Gap (Android) |
| Server health alerts | yes | event ignored | Gap (Android) |
| Notification controls in PWA Settings | on, off, system settings | in the server picker only | Gap (Android) |
| Biometric sign-in | Face ID, Touch ID | no | Gap (Android) |
| App lock | yes | no | Gap (Android) |
| Finish playback in the background, system media controls | yes | stops | Gap (Android) |
| Pause and highlight phrases in Listen | yes | no | Gap (Android) |
| Listen again after a spoken reply without a new confirmation | yes | asks for each recording | Gap (Android) |
| Send automatically (experimental) | yes | no | Gap (Android) |
| Choice of local voices | voices copied from the Mac | Phonon Toby or the system voice | Gap (Android) |
| Save server backup and health report from Settings | yes | only workspace files | Gap (Android) |
| Store review prompt | yes | no | Gap (Android), after the Play release |

Sources: `ios/README.md`, `ios/App/WebViewPool.swift` (injected capabilities),
`ios/App/Notifications.swift`, `ios/Widgets/`; `android/README.md`,
`AndroidManifest.xml`, and `Browser.kt`, `Voice.kt`, `Updates.kt`, `Downloads.kt`
and `QuickTiles.kt` in the Android sources.
