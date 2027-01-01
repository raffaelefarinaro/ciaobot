---
name: ciao-release-ios
description: Ship the Ciaobot iOS app (the XcodeGen project in ios/) — bump the version and build number, test, archive and upload with an App Store Connect API key, TestFlight, then App Store review and release. Use when a Ciaobot release touches ios/, or on "release the iOS app", "TestFlight", "App Store", "submit the iPhone app". Not for the engine (ciao-release) or the Mac app (release-mac).
---

# Releasing Ciaobot for iPhone and iPad

> Contributor/project skill — lives in the repo's workspace `skills/` folder, **not** `ciao/stock/skills/`. It is for people working *on* Ciaobot and is deliberately not packaged or shipped to end-user installs. `ciao sync-skills` mirrors it into the runtime-discovered `.claude/skills/` catalog. Don't move it into `ciao/stock/`.

This repository is public. Every App Store Connect identifier, key path, the
review server's address and its password live in the main checkout's
git-excluded `.env` and reach commands through the environment. Write the
variable **names** (`ASC_ISSUER_ID`, `ASC_ADMIN_KEY_ID`, `ASC_ADMIN_KEY_PATH`,
`ASC_APP_ID`, `ASC_TEAM_ID`, `IOS_BUNDLE_ID`, `IOS_REVIEW_SERVER_URL`,
`IOS_REVIEW_SERVER_PASSWORD`, `IOS_REVIEW_SERVER_SSH`) into commits, PRs and
issues; their values stay in `.env`.

`ios/README.md` owns the build and test commands and `ios/project.yml` owns the
version numbers; this skill is the sequence and the judgement around them. When
they disagree with this document, they win — fix this document in the same
change.

## When

Every Ciaobot release whose range touches `ios/`:

```bash
rtk proxy git fetch origin
rtk proxy git diff --stat <last-tag>..origin/develop -- ios/
```

Empty output: the release ships no iOS update; stop here. Otherwise
`/ciao-release` is not done until this skill has submitted the version for
review. An earlier TestFlight build does not count if `ios/` changed after it:
upload a new one. Start once `develop` is final for the release, so the build carries
exactly what the engine release carries.

The iOS version is independent of the engine version.

## Prerequisites

- Xcode at `/Applications/Xcode.app`; export
  `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` in the shell that
  builds. XcodeGen on `PATH`.
- An App Store Connect API key with the **Admin** role (`ASC_ADMIN_KEY_ID`,
  `ASC_ADMIN_KEY_PATH`, `ASC_ISSUER_ID`). Cloud signing needs it: a
  Developer-role key (`ASC_DEV_KEY_*`) gets 403 on certificates. The `.p8` file
  stays outside the repository, mode `0600`.
- `scripts/asc.py` (next to this file) in a scratch venv:
  ```bash
  python3 -m venv "$TMPDIR/asc-venv" && "$TMPDIR/asc-venv/bin/pip" install -q PyJWT cryptography
  asc() ( set -a; . ~/repos/ciaobot/.env; set +a
          "$TMPDIR/asc-venv/bin/python" <repo>/skills/ciao-release-ios/scripts/asc.py "$@" )
  asc state
  ```
  `state` lists the App Store versions, the newest builds and the review
  submissions. Read it first: it names the last version and build number. Every
  subcommand that writes takes `--dry-run`, which prints the requests and sends
  none. The script reads values from the environment and prints no secret.
- The review server (`IOS_REVIEW_SERVER_URL`) is up and runs this release:
  `( set -a; . ~/repos/ciaobot/.env; set +a; curl -fsS "$IOS_REVIEW_SERVER_URL/api/startup-status" )`
  answers, and its `version` field is the engine version being released (update it
  over `IOS_REVIEW_SERVER_SSH` first if it does not). Apple reviews against
  that server. It takes a password, not a key: feed `TEST_SERVER_PASSWORD` from
  the same `.env` to `ssh` through an `SSH_ASKPASS` script with
  `SSH_ASKPASS_REQUIRE=force`, never on the command line. Stop `ciaobot`, back up
  its workspace and home, run the release's `install.sh --workspace <dir>
  --no-service` as the service user, start it, then send one test message.
- The privacy policy page (`site/ios.html`, linked from
  `ios/AppStore/metadata/en-US/privacy_url.txt`) is live from `main`.

## 1. Bump

In `ios/project.yml`, `settings.base`:

- `CURRENT_PROJECT_VERSION`: one above the highest build number `asc state`
  shows, on **every** upload. Apple refuses a reused build number, so a rejected
  build needs a new number too. Commit the number you upload; TestFlight can be
  ahead of the repository when a build was numbered on the command line.
- `MARKETING_VERSION`: once per App Store version. Patch for fixes, minor for
  features, judged on the `ios/` diff alone.

The app and both extensions read these through `$(MARKETING_VERSION)` and
`$(CURRENT_PROJECT_VERSION)`; keep it that way (they were literals once and
build 1 went up as 1.0). Write `ios/AppStore/metadata/en-US/release_notes.txt`
in the same change: the iOS-relevant lines of the release notes from
`/ciao-release-notes`, plain sentences, no links. App Store Connect requires
release notes on every version after the first.

The bump is a branch off `develop` and a PR into `develop`, merged before the
engine release is cut. Build from the merged commit, never from a dirty tree.

## 2. Test

From the merged commit, in a detached worktree:

```bash
git -c core.fsmonitor=false worktree add --detach "$SCRATCH" origin/develop
cd "$SCRATCH/ios" && xcodegen generate
```

Then run the test command from `ios/README.md` (`xcodebuild test -scheme Ciaobot`
on an iPhone simulator). Green tests are the gate for the archive; a failure is
an issue on `develop`, not a fix in this session.

## 3. Archive and upload

`ios/AppStore/ExportOptions.plist` exports to disk. Upload with a copy whose
destination is `upload`:

```bash
cp AppStore/ExportOptions.plist "$TMPDIR/ExportOptions-upload.plist"   # in $SCRATCH/ios
plutil -replace destination -string upload "$TMPDIR/ExportOptions-upload.plist"
( set -a; . ~/repos/ciaobot/.env; set +a
  AUTH=(-allowProvisioningUpdates
        -authenticationKeyPath "$ASC_ADMIN_KEY_PATH"
        -authenticationKeyID "$ASC_ADMIN_KEY_ID"
        -authenticationKeyIssuerID "$ASC_ISSUER_ID")
  xcodebuild archive -project Ciaobot.xcodeproj -scheme Ciaobot -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$TMPDIR/Ciaobot.xcarchive" "${AUTH[@]}" \
    > "$TMPDIR/ios-archive.log" 2>&1; echo "archive EXIT=$?"
  xcodebuild -exportArchive -archivePath "$TMPDIR/Ciaobot.xcarchive" \
    -exportOptionsPlist "$TMPDIR/ExportOptions-upload.plist" -exportPath "$TMPDIR/ios-export" "${AUTH[@]}" \
    > "$TMPDIR/ios-export.log" 2>&1; echo "export EXIT=$?" )
```

Both must print `EXIT=0`; the export log ends with `Upload succeeded`. Read the
logs with `grep`, never through a pipe into `tail` (the pipe hides the exit
code). Check the archived version before trusting the upload:
`/usr/libexec/PlistBuddy -c 'Print ApplicationProperties' "$TMPDIR/Ciaobot.xcarchive/Info.plist"`
shows the marketing version and build number from step 1.

## 4. TestFlight

```bash
asc wait-build <build>      # polls until App Store Connect has processed it: VALID
asc testflight <build>      # export compliance + the internal "Owner" group
```

`Info.plist` sets `ITSAppUsesNonExemptEncryption` to false, so the build skips
the export compliance question; `testflight` sets it on the build if a build
ever arrives without it. The `Owner` group receives every build, so
`testflight` usually reports nothing to add.

Install the build from TestFlight on the operator's iPhone and open it: it
reaches the operator's server, signs in, opens a chat, and the widgets load.
The operator confirms. A defect here stops the submission and becomes an issue.

## 5. App Store version

Run `python3 scripts/upstream_pins.py` from the repository root. Report newer
engines, models and libraries in this app, and stop for an advisory that affects it.
Adopt updates through a separate `develop` PR.

Use the [shared release coverage table](../ciao-upkeep/SKILL.md#release-coverage)
for the tested build, including app, widgets, Share, Siri and permission prompts.
Before running `prepare-version`, inspect the enabled App Store locales and
existing translations in App Store Connect. The helper writes **one text to
every locale**. Its dry run cannot verify language coverage. If locales need
different text, skip that command and prepare the version in App Store Connect,
preserving each translation and completing the same build and review fields.

```bash
asc prepare-version <version> <build> \
  --whats-new-file <repo>/ios/AppStore/metadata/en-US/release_notes.txt \
  --review-notes-file <repo>/ios/AppStore/review_notes.txt \
  --release-type MANUAL            # or AFTER_APPROVAL, see step 6
asc state                          # the version lists the new build
```

`prepare-version` creates the version (or renames the one editable version
Apple allows), writes `whatsNew` to every localization, attaches the build,
sets the release type, and fills the review notes, replacing
`{{REVIEW_PASSWORD}}` with `IOS_REVIEW_SERVER_PASSWORD` from the environment.
The contact on a new version's review details is copied from the previous
version. Run it with `--dry-run` first and read the requests.

Before `asc submit <version>`, read back every locale's What's New in App Store
Connect and compare it with the reviewed copy. Record locale and result in the
release table. Stop for missing, overwritten or unreviewed translations unless
the maintainer explicitly defers the gap. `asc state` alone checks no copy.

`submit` creates a review submission, adds the version and submits it. The
release is **submitted** when `asc state` shows a submission in
`WAITING_FOR_REVIEW`. Report that to `/ciao-release`.

Metadata that did not change (description, keywords, screenshots, age rating,
category, price, availability) carries over from the previous version. Pass
`--description-file` to `prepare-version` when the description changed. Replace
screenshots with `asc screenshots <version> APP_IPHONE_67 <files…>` (1320×2868)
and `APP_IPAD_PRO_3GEN_129` (2064×2752); the files appear in the order given.
For other fields (`appInfos`) add a subcommand rather than clicking.

## 6. After approval

The release type set in step 5 decides what happens on approval:

- `MANUAL` (default): the version waits in `PENDING_DEVELOPER_RELEASE`. Release
  it with `asc release <version>` once the engine release it needs is the
  GitHub `latest` release (`/ciao-release` step 6). Pick this when the app
  depends on engine changes in the same release.
- `AFTER_APPROVAL`: Apple releases it as soon as it is approved. Pick this
  for an app-only fix that works with the engine already out.

A rejection arrives by email and in App Store Connect's Resolution Center.
Answer or fix through a PR on `develop`, bump `CURRENT_PROJECT_VERSION`, and
go again from step 2 with the same marketing version.

## Web UI only

App Store Connect's API cannot do these; the operator does them in the browser
(the UI may be in Italian): create the app record, generate API keys, answer
App Privacy and press Publish, and the EU DSA trader status. Ask the operator
when one of them blocks a step.

## Traps

- **Developer-role key → 403.** Archive and export need the Admin key.
- **Build stuck before VALID.** A build is attachable only once processing
  reaches `VALID`; `prepare-version` and `testflight` refuse earlier.
  `INVALID` comes with an email naming the reason.
- **Privacy policy URL must resolve.** Review fails when `site/ios.html` is
  not live on `main`; the site deploys from `main`, so a new page ships with
  the engine release, before the submission.
- **Mainland China stays out of availability.** Selling there needs an AIGC
  filing; keep it removed when editing availability.
- **Full-bleed icon.** The app icon must fill the square: no rounded corners or
  black baked into the PNG. iOS applies the mask.
- **Review server down or behind.** Apple reviews against
  `IOS_REVIEW_SERVER_URL`. A server that is down or on the previous engine is a
  rejection; check it on the day you submit.
- **Review notes hold a placeholder.** `ios/AppStore/review_notes.txt` carries
  `{{REVIEW_PASSWORD}}`; the password is filled at submit time from the
  environment and never committed or printed.
