#!/bin/sh
# Keep the pins in sync with mac/Phonon/Sources/CiaoPhonon/Assets.swift.
set -eu
case "${1:-}" in
    /*) output=$1 ;;
    *) echo "usage: $0 /absolute/output/assets" >&2; exit 2 ;;
esac
cd -P "$(dirname "$0")/../.."
model=https://huggingface.co/gradium/phonon-31m-en/resolve/0a1604157a6c659480e779361a61f809451d0d49
voice=https://huggingface.co/gradium/phonon-voices/resolve/da6c9ec0d47be8df5c87c730a3aa97187f3229c3/voices/dME3IWyZBvmh1n1q.safetensors
case "$(uname -s)" in
    Darwin) cache="$HOME/Library/Caches" ;;
    *) cache="${XDG_CACHE_HOME:-$HOME/.cache}" ;;
esac
cache="$cache/Ciaobot/Phonon-0a160415-Q8-Toby"
mkdir -p "$cache/voices" "$output/phonon/voices" "$output/ThirdPartyLicenses"

verified() {
    [ -f "$1" ] || return 1
    if command -v sha256sum >/dev/null; then
        sum=$(sha256sum < "$1") || return 1
    else
        sum=$(shasum -a 256 < "$1") || return 1
    fi
    [ "${sum%% *}" = "$2" ]
}

# Verify temporary files before publishing to either the shared cache or APK inputs.
tmp=
trap 'rm -f "$tmp"' EXIT
publish() {
    verified "$tmp" "$2" || { echo "SHA-256 mismatch: $1" >&2; exit 1; }
    chmod 644 "$tmp"
    mv -f "$tmp" "$1"
    tmp=
}

: > "$output/toby.sha256"
asset() {
    name=$1
    digest=$2
    if [ "$#" = 2 ]; then printf '%s %s\n' "$digest" "$name" >> "$output/toby.sha256"; fi
    destination="$output/${3:-phonon/$name}"
    verified "$destination" "$digest" && return 0
    source="$cache/$name"
    if [ "$name" = LICENSE-voices ]; then
        source=mac/Phonon/LICENSE-voices
    elif ! verified "$source" "$digest"; then
        url="$model/$name"
        if [ "$name" = voices/Toby.safetensors ]; then url=$voice; fi
        tmp=$(mktemp "$cache/.download.XXXXXX")
        curl --disable --fail --silent --show-error --location \
            --proto '=https' --proto-redir '=https' --retry 3 \
            --connect-timeout 20 --max-time 600 --output "$tmp" "$url"
        publish "$source" "$digest"
    fi
    tmp=$(mktemp "$output/.asset.XXXXXX")
    cp "$source" "$tmp"
    publish "$destination" "$digest"
}

asset config.json b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85
asset tokenizer.json 691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936
asset model.q8.gguf a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae
asset voices/Toby.safetensors 09ab315c7f4b72b4d71e66cb756184cedfb1f14d222d096e115bf95bfe7b29dc
asset LICENSE c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4 ThirdPartyLicenses/LICENSE-phonon
asset LICENSE-voices 79d95136ba8e76fd0ec048ba313e4182413ffe040aa896c5e6ea741263059273 ThirdPartyLicenses/LICENSE-voices
