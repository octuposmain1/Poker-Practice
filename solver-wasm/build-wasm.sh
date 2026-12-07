#!/usr/bin/env sh
# Builds the WebAssembly solver into public/pkg-st (single-threaded, SIMD) and public/pkg-mt (multi-threaded, SIMD,
# for cross-origin-isolated pages). The built bundles are committed: deploys serve them as they are.
#
#   ./build-wasm.sh          both bundles (pkg-mt is skipped, with a note, when the nightly toolchain is missing)
#   ./build-wasm.sh st       pkg-st only
#   ./build-wasm.sh mt       pkg-mt only
#
# Needs rustup (stable toolchain with the wasm32-unknown-unknown target) and wasm-pack:
#   rustup target add wasm32-unknown-unknown
#   cargo install wasm-pack
# and for pkg-mt the nightly toolchain with the standard library's sources (shared-memory wasm rebuilds std):
#   rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown
set -eu
cd "$(dirname "$0")"
what="${1:-all}"
out=../public

if [ "$what" != mt ]; then
  echo "== pkg-st"
  RUSTFLAGS="-C target-feature=+simd128" \
    wasm-pack build --release --target web --no-typescript --no-pack --out-dir "$out/pkg-st" --out-name solver_wasm
  rm -f "$out/pkg-st/.gitignore"
fi

if [ "$what" != st ]; then
  if rustup run nightly rustc --version >/dev/null 2>&1; then
    echo "== pkg-mt"
    RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C link-arg=--shared-memory -C link-arg=--max-memory=1073741824 -C link-arg=--import-memory -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base" \
      rustup run nightly wasm-pack build --release --target web --no-typescript --no-pack --out-dir "$out/pkg-mt" --out-name solver_wasm \
      -- --features threads -Z build-std=panic_abort,std
    rm -f "$out/pkg-mt/.gitignore"
  elif [ "$what" = mt ]; then
    echo "pkg-mt needs the nightly toolchain: rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown" >&2
    exit 1
  else
    echo "pkg-mt skipped (no nightly toolchain); the app falls back to pkg-st. To build it:" >&2
    echo "  rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown" >&2
  fi
fi
