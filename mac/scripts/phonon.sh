#!/bin/sh
# Build separately: SwiftPM alone doesn't compile MLX's Metal shaders.
set -eu
cd -P "$(dirname "$0")/.."
derived="$PWD/.build/phonon-xcode"
packages="$PWD/.build/phonon-packages"
products="$derived/Build/Products/Release"
framework="$products/PackageFrameworks/CiaoPhonon.framework"

case "${1:-}" in
    build)
        cd Phonon
        xcodebuild -quiet -scheme CiaoPhonon -configuration Release \
            -destination 'platform=macOS,arch=arm64' -derivedDataPath "$derived" \
            -clonedSourcePackagesDirPath "$packages" -onlyUsePackageVersionsFromResolvedFile \
            CODE_SIGNING_ALLOWED=NO build >&2
        test -s "$products/CiaoPhonon.swiftmodule/arm64-apple-macos.swiftmodule"
        test -s "$framework/CiaoPhonon"
        test -s "$products/mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib"
        printf '%s\n' "$products"
        ;;
    embed)
        contents=${2:?expected absolute app Contents path}
        executable=${3:?expected executable name}
        otool -L "$contents/MacOS/$executable" | grep -Fq '@rpath/CiaoPhonon.framework/' \
            || { echo "$executable does not link CiaoPhonon" >&2; exit 1; }
        mkdir -p "$contents/Frameworks" "$contents/Resources"
        ditto "$framework" "$contents/Frameworks/CiaoPhonon.framework"
        for name in mlx-swift_Cmlx MLXAudio_MLXAudioTTS swift-crypto_Crypto swift-transformers_Hub; do
            ditto "$products/$name.bundle" "$contents/Resources/$name.bundle"
        done
        ;;
    *) echo "usage: $0 build | embed APP/Contents EXECUTABLE" >&2; exit 2 ;;
esac
