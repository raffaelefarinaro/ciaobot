#!/bin/sh
# Copy the resolved Swift packages' redistribution terms, including notices
# SwiftPM excludes from its targets. FluidAudio excludes Frameworks (eSpeak)
# entirely; CohereV2Metal and FastClusterWrapper are linked into FluidAudio.
set -eu
destination=$1
checkouts=${2:-.build/checkouts}
case "${3:-mac}" in
    mac) set -- Sparkle/LICENSE Sparkle/Vendor/ed25519-sparkle/license.txt ;;
    ios) set -- ;;
    *) echo "Unknown Swift package platform" >&2; exit 1 ;;
esac
mkdir -p "$destination"
for name in \
    FluidAudio/LICENSE \
    FluidAudio/Sources/CohereV2Metal/LICENSE \
    FluidAudio/Sources/CohereV2Metal/PROVENANCE.md \
    FluidAudio/ThirdPartyLicenses/fastcluster-LICENSE.md \
    FluidAudio/ThirdPartyLicenses/vbx-LICENSE.md \
    EventSource/LICENSE.md \
    swift-asn1/LICENSE.txt swift-asn1/NOTICE.txt \
    swift-crypto/LICENSE.txt swift-crypto/NOTICE.txt \
    swift-collections/LICENSE.txt \
    swift-huggingface/LICENSE swift-jinja/LICENSE swift-transformers/LICENSE \
    yyjson/LICENSE \
    "$@"
do
    source_file="$checkouts/$name"
    [ -f "$source_file" ] && [ ! -L "$source_file" ] && [ -s "$source_file" ] \
        || { echo "Missing or invalid Swift dependency notice: $source_file" >&2; exit 1; }
    mkdir -p "$destination/${name%/*}"
    /usr/bin/install -m 644 "$source_file" "$destination/$name"
done
