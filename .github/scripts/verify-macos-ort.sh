#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: $0 arm64|x64 APP DMG" >&2
  exit 2
fi

case "$1" in
  arm64) arch=arm64 ;;
  x64) arch=x86_64 ;;
  *) echo "Unknown macOS architecture: $1" >&2; exit 2 ;;
esac
app="$2"
dmg="$3"
root="$(cd "$(dirname "$0")/../.." && pwd)"
version="$(sed -n 's/^const ORT_VERSION: &str = "\([^"]*\)";$/\1/p' "$root/src-tauri/build.rs")"
test -n "$version"
lib="$app/Contents/Frameworks/libonnxruntime.dylib"

test -s "$lib"
test "$(lipo -archs "$lib")" = "$arch"
codesign --verify --strict "$lib"
codesign --verify --deep --strict "$app"

# Actually load the bundled runtime on the native runner, including its
# transitive libraries, and exercise the same public API version ort uses.
python3 - "$lib" "$version" <<'PYTHON'
import ctypes
import pathlib
import sys

library = ctypes.CDLL(str(pathlib.Path(sys.argv[1]).resolve()))

class ApiBase(ctypes.Structure):
    _fields_ = [
        ("get_api", ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_uint32)),
        ("get_version_string", ctypes.CFUNCTYPE(ctypes.c_char_p)),
    ]

library.OrtGetApiBase.argtypes = []
library.OrtGetApiBase.restype = ctypes.POINTER(ApiBase)
api = library.OrtGetApiBase().contents
version = api.get_version_string().decode("ascii")
if version != sys.argv[2] or not api.get_api(int(version.split(".")[1])):
    raise SystemExit(f"Unexpected or unusable ONNX Runtime API: {version}")
print(f"Loaded ONNX Runtime {version} successfully")
PYTHON

for notice in LICENSE ThirdPartyNotices.txt; do
  cmp "$root/src-tauri/resources/licenses/onnxruntime/$notice" \
    "$app/Contents/Resources/licenses/onnxruntime/$notice"
done

# Verify the actual installer carries the signed app, not just the build output.
mount_point="$(mktemp -d)"
hdiutil attach -readonly -nobrowse -mountpoint "$mount_point" "$dmg" >/dev/null
trap 'hdiutil detach "$mount_point" >/dev/null; rmdir "$mount_point" 2>/dev/null || true' EXIT
installed="$mount_point/$(basename "$app")"
codesign --verify --deep --strict "$installed"
cmp "$lib" "$installed/Contents/Frameworks/libonnxruntime.dylib"
for notice in LICENSE ThirdPartyNotices.txt; do
  cmp "$app/Contents/Resources/licenses/onnxruntime/$notice" \
    "$installed/Contents/Resources/licenses/onnxruntime/$notice"
done
