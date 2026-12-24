# Ciaobot for Mac — agent guide

`docs/reference.md` is the product and behaviour reference; read the section for the area you change before editing it, and update it when behaviour changes. Keep `README.md` focused on the product summary and download link.

## Build and test

This directory is the Mac app inside the Ciaobot repository; the repository's root `AGENTS.md` applies too. Run every command below from `mac/`.

CI is the `mac-app` job in the root `.github/workflows/ci.yml` (macOS 15). It runs on develop PRs whose diff touches `mac/`, `pyproject.toml`, `uv.lock` or a pinned web file (see CI scope below), and on every release PR and manual run, and blocks on, in order: `swift test`, `swift build`, `scripts/build-app.sh`, `swift test --filter AppAssetsTests --filter BundledEngineTests`, `plutil -lint .build/Ciaobot.app/Contents/Info.plist`. `scripts/build-app.sh` builds the bundled engine from `HEAD`; it takes several minutes. It needs Python 3.12 or 3.13 (the first of `python3.12`, `python3.13` on `PATH`, else `python3` only when it is 3.12 or 3.13; anything newer, such as 3.14 or 3.15, is refused before the Swift build), Node and npm on `PATH`, a clean tracked tree (also no skip-worktree or assume-unchanged files) and network on a cold cache. CI scope (#3128 M4): `ciao/` or `web/` changes alone do not trigger `mac-app` on a develop PR, except the web files the Mac tests pin: `web/src/lib/workspaceColors.ts`, `web/src/styles/app.css` and `web/src/components/QuickEntryView.vue` (the composer radius and /quick inset the New Chat panel's corner mirrors), and `web/src/lib/voiceHandoff.ts` and `web/src/lib/quickPanelBridge.ts` (the panel's `ciaobot-voice-start` event and `created` voice flag, pinned by `QuickPanelVoiceTests`), which the `mac-scope` pathspec in `ci.yml` watches; the engine build of such changes runs on release PRs and manual dispatch. `package-notarized.sh` distribution-signs the engine (`scripts/engine_sign.py`), and `make-dmg.sh --app` and `make-appcast.sh` accept an engine-bearing app or archive only when `engine_sign.py check --distribution` passes (#3128 G).

On the maintainer's Mac, `xcode-select` points at the Command Line Tools, which cannot link the package manifest. Prefix every SwiftPM command:

```bash
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test
```

Use `Xcode-beta.app` instead on machines with only the beta installed.

Traps:

- FluidAudio needs the macOS 26 SDK for Core ML `int8`. The macOS 15 runner defaults to Xcode 16.4; keep CI and the ad-hoc release rehearsal on the same newer Xcode.
- `swift test` exits nonzero on any failure; never pipe it into `grep`/`tail` and then commit in the same `&&` chain — the pipeline's exit status is the filter's, so a red suite still commits. Check the `Executed … with 0 failures` line first.
- Under full-suite load `SparklePackagingTests` can fail with `fork: Resource temporarily unavailable` (local process limit). Re-run that suite alone with `--filter SparklePackagingTests`; green there means a flake, a real failure fails again.
- Never set `timeoutIntervalForResource` on a WebSocket session. URLSession leaves the TCP connection open when it times out a WebSocket task itself (cancel and invalidation do not release it), so a capped, reconnecting stream leaks connections until new ones fail with `ENOMEM`. Detect dead peers with `sendPing`.
- Tests never open a real menu or leave a status item in the menu bar; follow the fakes in `MenuBarTests` / `MenubarChatsTests`.
- In a test shell script, probing a descriptor with `{ true >&$n; }` makes `/bin/sh` itself hold fds 10 and 11 (its saved copies), so a leak check must allow those two. Plant the descriptor you expect to stay closed at a known number (`fcntl(fd, F_DUPFD, 40)`).

## Git

All pull requests target `develop` of `raffaelefarinaro/ciaobot`, like the rest of the repository. Releases use the `release-mac` skill (`skills/release-mac/` at the repository root). Publishing is operator-only: the Developer ID identity, the notary key and the Sparkle EdDSA private key are used from the operator's keychain, never from CI or an agent session.

## Agent learnings

- When the local gate fails to compile with "Sparkle not found" while a fresh worktree of the same commit builds, the checkout's stale `.build/out` cache is the cause; delete `.build/out` rather than chasing the code.
- The supplied brand PNGs carry a print resolution (`icon-512.png` at 300 dpi, the wordmarks at ~207 dpi), so `NSImage.size` is not their pixel size. Compare `NSBitmapImageRep.pixelsWide/pixelsHigh` in tests and keep `.resizable()` in views that size them by points.
