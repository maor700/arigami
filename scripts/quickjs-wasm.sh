#!/usr/bin/env bash
# Build the QuickJS WebAssembly that runs permission scripts (server/lib/policy-script-run.ts) from pinned source, in a
# pinned compiler image with no network, and compare it with what is installed. Not part of CI: the image is about 0.8 GB.
# Run it when the package version changes, then update the pins here and scripts/quickjs-wasm.sha256 (see docs/SECURITY.md).
#   scripts/quickjs-wasm.sh [keep-dir]     needs git, docker, sha256sum; exits 1 when anything differs
set -euo pipefail
WRAPPER=https://github.com/justjake/quickjs-emscripten.git WRAPPER_REV=df4efb9ef2cb25c417ecb57986da462d11b244ed # 0.32.0
QUICKJS=https://github.com/bellard/quickjs.git QUICKJS_REV=f1139494d18a2053630c5ed3384a42bb70db3c53             # 2025-09-13
IMAGE=emscripten/emsdk@sha256:c89732ef63a56de5a96395c5a8c1c7904f7420131a045406e6fedc4cbe1cc198                # 5.0.1
VARIANT=quickjs-wasmfile-release-sync

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fetch() { git init -q "$3" && git -C "$3" fetch -q --depth 1 "$1" "$2" && git -C "$3" checkout -q FETCH_HEAD && [ "$(git -C "$3" rev-parse HEAD)" = "$2" ]; }
fetch "$WRAPPER" "$WRAPPER_REV" "$work/src"
fetch "$QUICKJS" "$QUICKJS_REV" "$work/quickjs"

echo "== the QuickJS in the wrapper's tree, against its own repository (the wrapper's one patch is expected)"
git -C "$work/quickjs" apply --directory= -p3 "$work/src/vendor/quickjs-patches/0166-webkit-wasm.patch"
diff -r --exclude=.git "$work/quickjs" "$work/src/vendor/quickjs"

echo "== build"
mkdir "$work/out"
cat > "$work/build.sh" <<'B'
set -e
o=/tmp/o; mkdir $o; cd /src/packages/variant-quickjs-wasmfile-release-sync
# the exported functions: every QTS_ function of the interface
python3 -I -c 'import re,json; s=open("/src/c/interface.c").read(); print(json.dumps(["_"+m.group(2) for m in re.finditer(r"^([\w()* ]+[\s*]+)(QTS_\w+)(\((.*?)\)) ?\{$", s, re.M)] + ["_malloc","_free"]))' > $o/symbols.json
# the flags of the variant's Makefile
flags="-s MODULARIZE=1 -s IMPORTED_MEMORY=1 -s EXPORT_NAME=QuickJSRaw -s INVOKE_RUN=0 -s ALLOW_MEMORY_GROWTH=1 -s ALLOW_TABLE_GROWTH=1 -s STACK_SIZE=5MB -s SUPPORT_ERRNO=0
 -s IGNORE_MISSING_MAIN=0 --no-entry -s AUTO_JS_LIBRARIES=0 -s -lccall.js -s AUTO_NATIVE_LIBRARIES=0 -s AUTO_ARCHIVE_INDEXES=0 -s DEFAULT_TO_CXX=0 -s ALLOW_UNIMPLEMENTED_SYSCALLS=0
 -s MIN_NODE_VERSION=160000 -s NODEJS_CATCH_EXIT=0 -s EXPORTED_RUNTIME_METHODS=@../../exportedRuntimeMethods.json -Oz -flto --closure 1 -s FILESYSTEM=0
 --pre-js ../../templates/pre-extension.js --pre-js ../../templates/pre-wasmMemory.js"
defs="-D_GNU_SOURCE -DCONFIG_VERSION=\"$(cat /src/vendor/quickjs/VERSION)\" -DCONFIG_STACK_CHECK"
objs=$o/interface.o
emcc $flags -Wcast-function-type -c -o $o/interface.o ../../c/interface.c
for f in quickjs dtoa libregexp libunicode cutils quickjs-libc; do emcc $flags $defs -c -o $o/$f.o ../../vendor/quickjs/$f.c; objs="$objs $o/$f.o"; done
emcc $flags -Wcast-function-type -s EXPORTED_FUNCTIONS=@$o/symbols.json -o /out/emscripten-module.mjs $objs
B
docker run --rm --network none -u "$(id -u):$(id -g)" -v "$work/src:/src:ro" -v "$work/out:/out" -v "$work/build.sh:/build.sh:ro" "$IMAGE" bash /build.sh 2>"$work/log" || { cat "$work/log"; exit 1; }
[ $# -eq 0 ] || { mkdir -p "$1"; cp "$work/out/"* "$1/"; }

echo "== ours, against the recorded checksums"
(cd "$work/out" && sha256sum -c "$root/scripts/quickjs-wasm.sha256")
echo "== installed package, against ours"
for f in emscripten-module.wasm emscripten-module.mjs; do cmp "$work/out/$f" "$root/node_modules/@jitl/$VARIANT/dist/$f"; echo "$f: identical ($(wc -c < "$work/out/$f") bytes)"; done
