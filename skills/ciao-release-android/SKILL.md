---
name: ciao-release-android
description: Ship the Ciaobot Android app (the Kotlin project in android/) to Google Play — bump the version, test, build and sign the bundle, upload it to internal testing, then publish it to testers or production with the engine release. Use when a Ciaobot release touches android/, or on "release the Android app", "Google Play", "Play Console", "closed testing", "upload the AAB". Not for the engine (ciao-release), the Mac app (release-mac) or iPhone (ciao-release-ios).
---

# Releasing Ciaobot for Android

> Contributor/project skill — lives in the repo's workspace `skills/` folder, **not** `ciao/stock/skills/`. It is for people working *on* Ciaobot and is not shipped to end-user installs.

This repository is public. The upload key, its password and the Play account
stay out of it. Write paths as variables and never print the password.
`android/README.md` owns the build and test commands and
`android/app/build.gradle.kts` owns the version numbers; when they disagree
with this document, they win.

## When

Every Ciaobot release whose range touches the app or what it packages:

```bash
rtk proxy git fetch origin
rtk proxy git diff --stat <last-tag>..origin/develop -- android/ mac/Localization/ mac/Phonon/
```

Also compare with the commit that last changed `versionCode`: a Play build can
predate later Android fixes in the same release. Empty output for both means
no Android update; say so in the release PR and stop.

The Android version is independent of the engine and iOS versions.

## Prerequisites

- JDK 17 or 21 in `JAVA_HOME`, `ANDROID_HOME`, and the NDK and Rust toolchain
  that `android/README.md` lists.
- The upload key directory, outside the repository, mode `0600` files:
  `upload.jks` (alias `upload`) and `password`. Set `ANDROID_UPLOAD_DIR` to it;
  on the maintainer's Mac it is `~/Library/Application Support/Ciaobot/android-upload`.
  Pass the password with `-storepass:file`, never as an argument or in output.
- A browser signed in to the Play Console account that owns
  `com.raffaelefarinaro.ciaobot`. There is no Play API key; uploads go through
  the console. The operator signs in, never the agent.

## 1. Bump

In `android/app/build.gradle.kts`: `versionCode` one above the highest in Play
Console → App bundle explorer, on **every** upload (Play refuses a reused
code), and `versionName` patch for fixes, minor for features. Make it a PR into
`develop`, merged before the engine release is cut. If the cut already
happened, put the same merged commit on the release branch.

## 2. Test and build

From the merged commit, in a clean worktree, in `android/`:

```bash
./gradlew testDebugUnitTest testReleaseUnitTest lintDebug bundleRelease > "$TMPDIR/android-build.log" 2>&1
echo "EXIT=$?"
```

A failure is an issue on `develop`, not a fix in the release session.

## 3. Sign and check

```bash
OUT="$ANDROID_UPLOAD_DIR/Ciaobot-<versionName>-<versionCode>-release.aab"
"$JAVA_HOME/bin/jarsigner" -keystore "$ANDROID_UPLOAD_DIR/upload.jks" \
  -storepass:file "$ANDROID_UPLOAD_DIR/password" \
  -signedjar "$OUT" app/build/outputs/bundle/release/app-release.aab upload
"$JAVA_HOME/bin/jarsigner" -verify "$OUT"      # "jar verified."
```

Do not overwrite an earlier bundle. A bundle with the offline voice is about
90 MB; one near 7 MB is missing the voice assets and must not be uploaded.

## 4. Internal testing

Play Console → Testing → Internal testing → Create new release. Upload the
bundle, check that the version and code match, and add the Android lines of the
release notes (500 characters at most, for each listed language). Roll it out.
Read every warning before confirming; a new permission or declaration is a stop
for the operator.

The operator installs it on a phone and checks pairing, a chat, dictation,
sharing and the widgets. A defect stops the release of this build.

## 5. Publish with the release

Once the engine release is GitHub's `latest`, promote the same build from
internal testing to the widest track Google has approved:

- **Closed testing (Alpha)** until production access is granted. Google asks
  for 12 opted-in testers for 14 days in a row before the app can apply.
- **Production** after that.

Send it to review, then read **Publishing overview**: the build must show as in
review or available, with nothing left under changes not yet sent. With managed
publishing on, an approved release also needs **Publish**.

Report the version, code, track and review status to `/ciao-release`. Keep
`site/mobile.html`, `site/releases.html` and the release notes naming the track
people can actually join.

## Traps

- **Uploaded is not published.** A draft release or an unsent change reaches
  nobody. Read the track and Publishing overview back after every step.
- **Internal and closed testing are separate.** Internal testers do not prove
  that closed testers have the build.
- **A lost upload key** is reset by the account owner in Play Console → App
  integrity. Google holds the app signing key.
