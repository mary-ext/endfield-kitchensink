#!/usr/bin/env bash
# builds `src/codec.wasm` and stamps `src/build-id.ts`. with a profiles file from `train.cpp`, ships that too.
# needs clang with the wasm32 target and wasm-ld; training: `clang++ -O3 -march=native -ffp-contract=off
# -std=c++20 -pthread train.cpp`
#
# profiles and contexts are part of the package format: packages name a profile by its index, so changing either
# makes older `--texture-codec bc7` packages unreadable: bump `BC7_FEATURE` in noclip-format's manifest with it
set -euo pipefail
profiles=${1:+$(realpath "$1")}
cd "$(dirname "$0")"

clang++ --target=wasm32 -std=c++20 -O3 -Wall \
	-msimd128 -mbulk-memory -mnontrapping-fptoint -msign-ext \
	-ffp-contract=off -fno-exceptions -fno-rtti -nostdlib \
	-Wl,--no-entry -Wl,--stack-first -Wl,-z,stack-size=65536 -Wl,--strip-all \
	wasm.cpp -o ../src/codec.wasm
if [ -n "$profiles" ]; then
	zstd -q -19 -f "$profiles" -o ../src/profiles.bin.zst
fi

id=$(cat ../src/codec.wasm ../src/profiles.bin.zst | sha256sum | cut -c1-16)
sed -i.bak "s/^export const BC7_BUILD_ID = .*/export const BC7_BUILD_ID = '$id';/" ../src/build-id.ts
rm ../src/build-id.ts.bak
echo "built $id"
