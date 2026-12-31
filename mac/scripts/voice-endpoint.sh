#!/bin/sh
# Provision both apps from the same immutable model revisions. Only the build
# host accesses the network. Keep downloaded weights out of source control.
set -eu
resources=${1:?expected absolute app resources path}
cd -P "$(dirname "$0")/.."
cache="$PWD/.build/voice-endpoint"
mkdir -p "$cache" "$resources/ThirdPartyLicenses"
scratch=$(mktemp -d "$cache/staging.XXXXXX")
trap 'rm -rf "$scratch"' EXIT

verified() {
    [ -f "$1" ] && [ ! -L "$1" ] && [ "$(shasum -a 256 < "$1")" = "$2  -" ]
}

model() {
    base="https://huggingface.co/$1/resolve/$2/$3"
    while read -r digest path; do
        file="$cache/$3/$path"
        dest="$resources/VoiceEndpoint/$3/$path"
        mkdir -p "$(dirname "$file")" "$(dirname "$dest")"
        if ! verified "$file" "$digest"; then
            curl -fsSL --proto '=https' --retry 3 --max-time 180 \
                "$base/$path" -o "$scratch/download"
            verified "$scratch/download" "$digest" || {
                echo "Invalid voice model checksum: $3/$path" >&2
                exit 1
            }
            mv "$scratch/download" "$file"
        fi
        /usr/bin/install -m 644 "$file" "$dest"
        verified "$dest" "$digest" || exit 1
    done
}

model FluidInference/silero-vad-coreml b419383c55c110e2c9271fa6ee0ea83d03c70d96 silero-vad-unified-256ms-v6.0.0.mlmodelc <<'EOF'
30945d54e32c3f15ec35dc6ee32128a27a6cdc03b0a12ffab04434069c49dfb5 analytics/coremldata.bin
0c3063bd09ba71c26ede0308d7c33591d0770e971a3fcc603ccad7ba1e8fb88d coremldata.bin
e00405801b86542dbb722a2ec2fff285e539836990f4fdc6aa321ce1105eb32c metadata.json
4f93e2b5920e851fbc0be1c21a2a76e170124467ed7b01125190aa32e795f8af model.mil
853cf34740d3f5061f977ebe2976f7c921b064261c9c4753b3a1196f2dba42b4 weights/weight.bin
EOF
model aufklarer/Smart-Turn-v3.2-CoreML 75f069717f500947195fa1945c46ddb472559cff smart_turn.mlmodelc <<'EOF'
1646746d0029e78d26be065e62602d4f89e51013ec238b653adf7d7d21057f89 analytics/coremldata.bin
9245ac99889c9d738cba6c89da9e851fd16488bf8effbc15a109d06b401c9383 coremldata.bin
41a6d9ac0f7d01d738e56ecdf4435e55f139591541b7cf1a4dba6b9ce2f1c9ef model.mil
b6295316741a0149e1fcab7cdf030e1b9bfb0eef778207accee91a2a9703a39c weights/weight.bin
EOF
/usr/bin/install -m 644 scripts/VoiceEndpoint-Licenses.txt "$resources/ThirdPartyLicenses/"
