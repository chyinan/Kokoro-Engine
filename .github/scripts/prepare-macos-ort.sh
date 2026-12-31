#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

# Keep the official release pin aligned with build.rs. Fresh release staging
# must not use a previous architecture/version's cached dylib.
version=1.23.0
grep -Fxq "const ORT_VERSION: &str = \"$version\";" src-tauri/build.rs

case "${1:-}" in
  arm64)
    arch=arm64
    checksum=8182db0ebb5caa21036a3c78178f17fabb98a7916bdab454467c8f4cf34bcfdf
    ;;
  x64)
    arch=x86_64
    checksum=a8e43edcaa349cbfc51578a7fc61ea2b88793ccf077b4bc65aca58999d20cf0f
    ;;
  *) echo "Usage: $0 arm64|x64" >&2; exit 2 ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
name="onnxruntime-osx-$arch-$version"
archive="$tmp/$name.tgz"
curl --fail --location --silent --show-error --retry 3 \
  "https://github.com/microsoft/onnxruntime/releases/download/v$version/$name.tgz" \
  --output "$archive"
printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c -

# Extract the real, versioned library rather than the archive's relative link.
tar -xOf "$archive" "./$name/lib/libonnxruntime.$version.dylib" >"$tmp/libonnxruntime.dylib"
test -s "$tmp/libonnxruntime.dylib"
for notice in LICENSE ThirdPartyNotices.txt; do
  tar -xOf "$archive" "./$name/$notice" >"$tmp/$notice"
  cmp "$tmp/$notice" "src-tauri/resources/licenses/onnxruntime/$notice"
done
cp "$tmp/libonnxruntime.dylib" src-tauri/libonnxruntime.dylib
