#!/bin/sh
set -eu
cd -P "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
target="$PWD/.build/toby"

decoder() {
    cargo build --manifest-path Phonon/Cargo.toml --locked --release \
        --target "$1" --target-dir "$target"
}

notices() {
    python3 -I scripts/rust_notices.py
    destination="$(dirname "$1")/ThirdPartyLicenses"
    mkdir -p "$destination"
    /usr/bin/install -m 644 Phonon/RustNotices.txt "$destination/RustNotices.txt"
    cmp Phonon/RustNotices.txt "$destination/RustNotices.txt"
}

assets() {
    # Run the same pinned manifest and SHA checks as the app, on the build host.
    unset SDKROOT
    tool=$(mktemp -d "$target/provision.XXXXXX")
    trap 'rm -rf "$tool"' EXIT
    xcrun --sdk macosx swiftc -parse-as-library -DPROVISION \
        Phonon/Sources/CiaoPhonon/Assets.swift -o "$tool/provision"
    "$tool/provision" "$1"
    cp Phonon/LICENSE-voices "$1/LICENSE-voices"
}

case "${1:-}" in
    mac|test)
        decoder aarch64-apple-darwin
        lib="$target/aarch64-apple-darwin/release/libciao_toby.a"
        action=$1
        set -- -Xlinker "$lib" -Xlinker -framework -Xlinker Accelerate \
            -Xlinker -framework -Xlinker Security -Xlinker -lc++ -Xlinker -liconv
        if [ "$action" = test ]; then
            assets "$target/Phonon"
            swift test --package-path Phonon "$@"
        else
            swift build --package-path Phonon -c release
            products=$(swift build --package-path Phonon -c release --show-bin-path)
            swift build -c release --product CiaobotMac \
                -Xswiftc -I -Xswiftc "$products" -Xswiftc -I -Xswiftc "$products/Modules" \
                -Xswiftc -I -Xswiftc "$PWD/Phonon/Imports" \
                -Xlinker "$products/libCiaoPhonon.a" "$@"
        fi
        ;;
    ios)
        decoder aarch64-apple-ios
        notices "${2:?expected app Phonon resource path}"
        assets "$2"
        ;;
    embed)
        contents=${2:?expected absolute app Contents path}
        executable=${3:?expected executable name}
        nm "$contents/MacOS/$executable" | grep -q ' _toby_start$' \
            || { echo "$executable does not link Toby" >&2; exit 1; }
        notices "$contents/Resources/Phonon"
        assets "$contents/Resources/Phonon"
        ;;
    *) echo "usage: $0 mac | test | ios APP/Phonon | embed APP/Contents EXECUTABLE" >&2; exit 2 ;;
esac
