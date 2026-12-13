#!/bin/sh
# Build and notarize in a fresh directory; never install or modify an app.
#
# One artifact ships: the notarized, stapled Ciaobot-<version>.dmg. Its volume
# holds the app next to an `Applications` symlink so the app is installed before
# it is launched; a copy run from the download folder is translocated by macOS
# and Sparkle then refuses to update it. The image is also Sparkle's update
# enclosure, so there is one file to download and one file to verify.
#
# CIAOBOT_ALSO_ZIP=1 additionally produces Ciaobot-<version>-notarized.zip for
# anyone who still needs an enclosure archive; the release flow never sets it.
# No .sha256 files are written — the digests are printed for the release notes,
# and GitHub publishes a digest per asset anyway.
#
# Authentication: an App Store Connect API key is preferred, because it needs
# no keychain item and no interactive approval. Set NOTARY_KEY_ID and
# NOTARY_ISSUER (and optionally NOTARY_KEY for the .p8 path; the default is the
# conventional ~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8). A
# notarytool keychain profile is still accepted through NOTARY_PROFILE as a
# fallback. Nothing here reads, prints or stores a password.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$root"
: "${SIGNING_IDENTITY:?Set SIGNING_IDENTITY to a Developer ID Application identity}"

die() {
    printf 'package-notarized: %s\n' "$1" >&2
    exit 1
}

# Resolve one authentication method before doing any work, so a missing
# credential fails before a long build rather than after it.
notary_key=
if [ -n "${NOTARY_KEY_ID:-}" ] && [ -n "${NOTARY_ISSUER:-}" ]; then
    notary_key=${NOTARY_KEY:-$HOME/.appstoreconnect/private_keys/AuthKey_$NOTARY_KEY_ID.p8}
    case $notary_key in
        *.p8) ;;
        *) die "the API key must be a .p8 file: $notary_key" ;;
    esac
    [ -r "$notary_key" ] || die "cannot read the API key at $notary_key"
elif [ -n "${NOTARY_PROFILE:-}" ]; then
    :
else
    die "set NOTARY_KEY_ID and NOTARY_ISSUER (App Store Connect API key), or NOTARY_PROFILE"
fi

submit_for_notarization() {
    notary_artifact=$1
    notary_result=$2
    shift 2
    xcrun notarytool submit "$notary_artifact" "$@" --wait --output-format json \
        > "$notary_result"
    python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("Notarization:", r.get("status"), "submission:", r.get("id")); sys.exit(0 if r.get("status") == "Accepted" else 1)' "$notary_result"
}

scripts/build-app.sh
output=$(mktemp -d "${TMPDIR:-/tmp}/ciaobot-notarized.XXXXXX")
bundle=$output/Ciaobot.app
ditto .build/Ciaobot.app "$bundle"
chmod -R u+w "$bundle"
xattr -cr "$bundle" 2>/dev/null || true
# The bundled engine (#3128 G). Its Mach-O files are signed inside-out with the
# Developer ID identity, hardened runtime and a secure timestamp, no entitlements,
# before Sparkle and the app, so the app's seal covers already-signed code. The
# SDK's own CLI keeps Anthropic's signature (verified, not re-signed). The check
# afterwards is the gate: an outer seal alone passes `codesign --verify --deep`
# over unsigned engine files, and notarization would reject them.
engine=$bundle/Contents/Resources/engine
[ -d "$engine" ] && [ ! -L "$engine" ] || die "the app has no bundled engine at Contents/Resources/engine"
command -v python3 >/dev/null \
    && python3 -I -S -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)' \
    || die "python3 3.12 or newer is required to sign the bundled engine"
update_config=release/update-config.env
[ -f "$update_config" ] && [ ! -L "$update_config" ] || die "release/update-config.env is missing"
# Only UPDATE_TEAM_ID is read, and only by name: the public config is never
# sourced here, so assigning PATH or SIGNING_IDENTITY in it cannot redirect
# signing or tool lookup in this run. The identifier must stay a plain team id.
UPDATE_TEAM_ID=$(sed -n 's/^UPDATE_TEAM_ID=//p' "$update_config")
[ -n "$UPDATE_TEAM_ID" ] || die "release/update-config.env has no UPDATE_TEAM_ID"
case $UPDATE_TEAM_ID in
    *[!A-Z0-9]*) die "UPDATE_TEAM_ID must be a plain Apple team identifier: $UPDATE_TEAM_ID" ;;
esac
python3 -I -S scripts/engine_sign.py sign --distribution "$UPDATE_TEAM_ID" "$SIGNING_IDENTITY" "$engine" \
    || die "could not distribution-sign the bundled engine"
engine_version=$(python3 -I -S -c 'import json, sys; print(json.load(open(sys.argv[1]))["engine"]["version"])' "$engine/provenance.json")

# The engine version probe runs the real launcher under `env -i`: an empty
# environment of its own, with PYTHONDONTWRITEBYTECODE=1 re-asserted so a
# bytecode-writing python could not drop __pycache__ into the bundle. The probe
# must change nothing: the engine's full inventory (path, size, sha256 of every
# file, via `scripts/engine_sign.py inventory`) is read before and after, and
# any difference refuses the run.
inventory() {
    python3 -I -S scripts/engine_sign.py inventory "$engine" > "$1" \
        || die "could not inventory the bundled engine"
}
inventory "$output/engine-inventory-before.json"
[ "$(env -i PYTHONDONTWRITEBYTECODE=1 "$engine/bin/ciao" --version)" = "ciao $engine_version" ] \
    || die "the signed engine does not report version $engine_version"
inventory "$output/engine-inventory-after.json"
cmp -s "$output/engine-inventory-before.json" "$output/engine-inventory-after.json" \
    || die "the engine version check changed the bundled engine"
# Sign Sparkle's nested helpers inside-out before the app. Signing the app
# first would make the framework's later re-signing invalidate the app seal.
sparkle=$bundle/Contents/Frameworks/Sparkle.framework
if [ -d "$sparkle" ]; then
    scripts/sign-sparkle.sh --distribution "$SIGNING_IDENTITY" "$sparkle"
fi
phonon=$bundle/Contents/Frameworks/CiaoPhonon.framework
if [ -d "$phonon" ]; then
    codesign --force --options runtime --timestamp --sign "$SIGNING_IDENTITY" "$phonon"
fi
# macOS-style App Groups bind the app and both extensions to this Developer ID
# team. Only the extensions are sandboxed; neither gets network or WebKit
# access. The Share extension also reads the files a person shares with it.
widget=$bundle/Contents/PlugIns/CiaobotChatWidget.appex
[ -d "$widget" ] || die "the app has no WidgetKit extension"
share=$bundle/Contents/PlugIns/CiaobotShareExtension.appex
[ -d "$share" ] || die "the app has no Share extension"
group=$UPDATE_TEAM_ID.local.ciaobot.mac.chats
app_entitlements=$output/widget-app-entitlements.plist
widget_entitlements=$output/widget-extension-entitlements.plist
share_entitlements=$output/share-extension-entitlements.plist
plutil -create xml1 "$app_entitlements"
/usr/libexec/PlistBuddy -c "Add :com.apple.security.device.audio-input bool true" "$app_entitlements"
cp release/widget-sandbox.plist "$widget_entitlements"
cp release/share-sandbox.plist "$share_entitlements"
for entitlements in "$app_entitlements" "$widget_entitlements" "$share_entitlements"; do
    /usr/libexec/PlistBuddy -c "Add :com.apple.security.application-groups array" \
        -c "Add :com.apple.security.application-groups:0 string $group" "$entitlements"
done
for plist in "$bundle/Contents/Info.plist" "$widget/Contents/Info.plist" "$share/Contents/Info.plist"; do
    plutil -insert CiaobotWidgetAppGroup -string "$group" "$plist"
done
codesign --force --options runtime --timestamp --sign "$SIGNING_IDENTITY" \
    --entitlements "$widget_entitlements" "$widget"
codesign --force --options runtime --timestamp --sign "$SIGNING_IDENTITY" \
    --entitlements "$share_entitlements" "$share"
codesign --force --options runtime --timestamp --sign "$SIGNING_IDENTITY" \
    --entitlements "$app_entitlements" "$bundle"
rm "$app_entitlements" "$widget_entitlements" "$share_entitlements"
codesign --verify --deep --strict --verbose=2 "$bundle"
version=$(plutil -extract CFBundleShortVersionString raw -o - "$bundle/Contents/Info.plist")
case $version in ''|*[!0-9.]*) echo 'Invalid bundle version' >&2; exit 1 ;; esac
submission=$output/submission.zip
ditto -c -k --keepParent "$bundle" "$submission"
if [ -n "$notary_key" ]; then
    submit_for_notarization "$submission" "$output/notary-result.json" \
        --key "$notary_key" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER"
else
    submit_for_notarization "$submission" "$output/notary-result.json" \
        --keychain-profile "$NOTARY_PROFILE"
fi
xcrun stapler staple "$bundle"
xcrun stapler validate "$bundle"
spctl --assess --type execute --verbose=4 "$bundle"

# The ZIP is opt-in. When it is asked for it is verified exactly as before; the
# release flow does not ask, because the DMG is the enclosure.
archive=$output/Ciaobot-$version-notarized.zip
if [ "${CIAOBOT_ALSO_ZIP:-0}" = 1 ]; then
    ditto -c -k --keepParent "$bundle" "$archive"
    mkdir "$output/verify"
    ditto -x -k "$archive" "$output/verify"
    codesign --verify --deep --strict --verbose=2 "$output/verify/Ciaobot.app"
    xcrun stapler validate "$output/verify/Ciaobot.app"
    spctl --assess --type execute --verbose=4 "$output/verify/Ciaobot.app"
    printf 'Verified optional update archive: %s\n' "$archive"
fi

# --- The disk image -------------------------------------------------------

# The image is what a person downloads and what Sparkle downloads: its volume
# holds Ciaobot.app next to an Applications symlink, so installing it is the
# obvious action and updates work from /Applications. It is built from the
# stapled bundle, signed with the same Developer ID, notarized on its own with
# the same authentication, and stapled. Its digest is printed afterwards:
# stapling writes the ticket into the file, so a digest taken earlier would
# never match the published image.
dmg=$output/Ciaobot-$version.dmg
scripts/make-dmg.sh --app "$bundle" --output "$dmg" --identity "$SIGNING_IDENTITY"
if [ -n "$notary_key" ]; then
    submit_for_notarization "$dmg" "$output/notary-result-dmg.json" \
        --key "$notary_key" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER"
else
    submit_for_notarization "$dmg" "$output/notary-result-dmg.json" \
        --keychain-profile "$NOTARY_PROFILE"
fi
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature --verbose=4 "$dmg"

printf 'Verified notarized disk image: %s\n' "$dmg"
if [ -f "$archive" ]; then
    printf 'Verified optional update archive: %s\n' "$archive"
fi
printf 'Artifacts (publish exactly one asset, the DMG):\n'
printf '  %s\n' "$dmg"
printf '  SHA-256 %s\n' "$(shasum -a 256 "$dmg" | awk '{print $1}')"
if [ -f "$archive" ]; then
    printf '  %s\n' "$archive"
    printf '  SHA-256 %s\n' "$(shasum -a 256 "$archive" | awk '{print $1}')"
fi
printf 'Record the digest in the release notes; do not upload a .sha256 file.\n'
