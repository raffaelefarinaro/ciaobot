#!/bin/sh
# Publish the manual download and its byte-identical Sparkle enclosure.
#
# usage: scripts/publish-release.sh --tag TAG --asset PATH --notes PATH
#                                   [--title TITLE] [--repo OWNER/NAME]
#                                   [--draft] [--prerelease]
#
# Resolve the companion from the manual image. Publish the feed separately.
set -eu

usage() {
    cat <<'EOF'
usage: scripts/publish-release.sh --tag TAG --asset PATH --notes PATH
                                  [--title TITLE] [--repo OWNER/NAME]
                                  [--draft] [--prerelease]

  --tag TAG          the release tag, for example v0.1.2
  --asset PATH       Ciaobot-<version>.dmg beside Sparkle-<version>.dmg
  --notes PATH       a file with the release notes, including the DMG digest
  --title TITLE      release title; defaults to the tag
  --repo OWNER/NAME  repository to publish to; defaults to the current checkout
  --draft            create the release as a draft
  --prerelease       mark the release as a pre-release

Pass --asset once. Both images are verified against each other and uploaded.
EOF
}

die() {
    printf 'publish-release: %s\n' "$1" >&2
    exit 1
}

usage_error() {
    usage >&2
    exit 2
}

tag=
asset=
asset_count=0
notes=
title=
repo=
draft=0
prerelease=0
while [ $# -gt 0 ]; do
    case $1 in
        --tag)
            [ $# -ge 2 ] || usage_error
            tag=$2
            shift 2
            ;;
        --asset)
            [ $# -ge 2 ] || usage_error
            asset=$2
            asset_count=$((asset_count + 1))
            shift 2
            ;;
        --notes)
            [ $# -ge 2 ] || usage_error
            notes=$2
            shift 2
            ;;
        --title)
            [ $# -ge 2 ] || usage_error
            title=$2
            shift 2
            ;;
        --repo)
            [ $# -ge 2 ] || usage_error
            repo=$2
            shift 2
            ;;
        --draft)
            draft=1
            shift
            ;;
        --prerelease)
            prerelease=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            printf 'publish-release: unknown argument: %s\n' "$1" >&2
            usage_error
            ;;
    esac
done

[ -n "$tag" ] || usage_error
[ -n "$asset" ] || usage_error
[ -n "$notes" ] || usage_error

[ "$asset_count" -eq 1 ] \
    || die "expected exactly one asset argument for the manual DMG; got $asset_count"

case $tag in
    *[!A-Za-z0-9._-]*) die "tag must be a plain release tag, got: $tag" ;;
esac

[ -f "$asset" ] && [ ! -L "$asset" ] \
    || die "asset is missing, not a regular file, or a symlink: $asset"
[ -s "$asset" ] || die "asset is empty: $asset"
asset_name=$(basename "$asset")
case $asset_name in
    *.zip) die "refusing a ZIP: expected Ciaobot-<version>.dmg, got: $asset_name" ;;
    *.sha256) die "refusing a checksum asset: put the digest in the notes instead: $asset_name" ;;
    *.dmg) ;;
    *) die "asset must be Ciaobot-<version>.dmg, got: $asset_name" ;;
esac
printf '%s' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || die "expected vX.Y.Z, got: $tag"
version=${tag#v}
[ "$asset_name" = "Ciaobot-$version.dmg" ] || die "expected Ciaobot-$version.dmg for $tag"
sparkle=${asset%"$asset_name"}Sparkle-$version.dmg
[ -f "$sparkle" ] && [ ! -L "$sparkle" ] || die "missing or unsafe Sparkle image: $sparkle"
cmp -s "$asset" "$sparkle" || die "Sparkle image differs from the manual download"

[ -f "$notes" ] && [ ! -L "$notes" ] \
    || die "notes file is missing, not a regular file, or a symlink: $notes"

if [ -n "$repo" ]; then
    case $repo in
        */*) ;;
        *) die "repository must be OWNER/NAME, got: $repo" ;;
    esac
fi

command -v gh >/dev/null 2>&1 \
    || die "gh is not installed; install the GitHub CLI to publish a release"

# release-on-main creates the release for a version tag before the DMG exists.
# When that release is there, both images go onto it; otherwise the release is
# created here. The probe's output is discarded, and only its status matters.
set -- release view "$tag"
if [ -n "$repo" ]; then
    set -- "$@" --repo "$repo"
fi
if gh "$@" >/dev/null 2>&1; then
    set -- release upload "$tag" "$asset" "$sparkle"
    if [ -n "$repo" ]; then
        set -- "$@" --repo "$repo"
    fi
    gh "$@" || die "gh release upload failed"
    printf 'Attached both disk images to the existing release %s\n' "$tag"
    exit 0
fi

set -- release create "$tag" "$asset" "$sparkle"
if [ -n "$title" ]; then
    set -- "$@" --title "$title"
else
    set -- "$@" --title "$tag"
fi
set -- "$@" --notes-file "$notes"
[ "$draft" = 0 ] || set -- "$@" --draft
[ "$prerelease" = 0 ] || set -- "$@" --prerelease
if [ -n "$repo" ]; then
    set -- "$@" --repo "$repo"
fi

gh "$@" || die "gh release create failed"

printf 'Published both disk images for %s\n' "$tag"
