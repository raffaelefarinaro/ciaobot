#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || $1 != /* ]]; then
    echo "Usage: $0 <absolute-jniLibs-output-dir>" >&2
    exit 2
fi
cd "$(dirname "$0")"
case "$(uname -s)" in
    Darwin) host=darwin-x86_64 ;;
    Linux) host=linux-x86_64 ;;
    *) echo "Unsupported NDK host" >&2; exit 1 ;;
esac
bin="${ANDROID_HOME:?Set ANDROID_HOME}/ndk/28.2.13676358/toolchains/llvm/prebuilt/$host/bin"
if [[ ! -x "$bin/clang" ]]; then
    echo "Install Android NDK with sdkmanager 'ndk;28.2.13676358'" >&2
    exit 1
fi

build() {
    local abi=$1 target=$2 out=$3
    local cc="$bin/${target}28-clang"
    rustup run 1.90.0 cargo build --locked --release --target "$target" --target-dir target
    mkdir -p "$out/$abi"
    "$cc" -shared -fPIC -O2 -Wall -Werror toby.c "target/$target/release/libciao_toby.a" \
        -Wl,--exclude-libs,ALL,--gc-sections,-z,defs,-z,max-page-size=16384,-soname,libciao_toby.so \
        -ldl -lm -llog -s -o "$out/$abi/libciao_toby.so"
}

build arm64-v8a aarch64-linux-android "$1"
build x86_64 x86_64-linux-android "$1"
