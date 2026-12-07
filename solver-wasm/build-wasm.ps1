# Builds the WebAssembly solver into public/pkg-st (single-threaded, SIMD) and public/pkg-mt (multi-threaded, SIMD,
# for cross-origin-isolated pages). The built bundles are committed: deploys serve them as they are.
#
#   .\build-wasm.ps1          both bundles (pkg-mt is skipped, with a note, when the nightly toolchain is missing)
#   .\build-wasm.ps1 st       pkg-st only
#   .\build-wasm.ps1 mt       pkg-mt only
#
# Needs rustup (stable toolchain with the wasm32-unknown-unknown target) and wasm-pack:
#   rustup target add wasm32-unknown-unknown
#   cargo install wasm-pack
# and for pkg-mt the nightly toolchain with the standard library's sources (shared-memory wasm rebuilds std):
#   rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown
param([ValidateSet('all', 'st', 'mt')][string]$What = 'all')
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$out = Join-Path (Split-Path $PSScriptRoot -Parent) 'public'
$saved = $env:RUSTFLAGS

function Invoke-Checked([string]$exe, [string[]]$argv) {
  # wasm-pack and cargo log progress on stderr: judge them by their exit code only (Windows PowerShell would otherwise
  # turn redirected stderr lines into errors)
  $ErrorActionPreference = 'Continue'
  & $exe @argv
  if ($LASTEXITCODE -ne 0) { throw "$exe failed with exit code $LASTEXITCODE" }
}

try {
  if ($What -ne 'mt') {
    Write-Host '== pkg-st'
    $env:RUSTFLAGS = '-C target-feature=+simd128'
    Invoke-Checked 'wasm-pack' @('build', '--release', '--target', 'web', '--no-typescript', '--no-pack', '--out-dir', "$out\pkg-st", '--out-name', 'solver_wasm')
    Remove-Item -Force -ErrorAction SilentlyContinue "$out\pkg-st\.gitignore"
  }
  if ($What -ne 'st') {
    & rustup run nightly rustc --version *> $null
    if ($LASTEXITCODE -eq 0) {
      Write-Host '== pkg-mt'
      $env:RUSTFLAGS = '-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C link-arg=--shared-memory -C link-arg=--max-memory=1073741824 -C link-arg=--import-memory -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base'
      Invoke-Checked 'rustup' @('run', 'nightly', 'wasm-pack', 'build', '--release', '--target', 'web', '--no-typescript', '--no-pack', '--out-dir', "$out\pkg-mt", '--out-name', 'solver_wasm', '--', '--features', 'threads', '-Z', 'build-std=panic_abort,std')
      Remove-Item -Force -ErrorAction SilentlyContinue "$out\pkg-mt\.gitignore"
    } elseif ($What -eq 'mt') {
      throw 'pkg-mt needs the nightly toolchain: rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown'
    } else {
      Write-Warning 'pkg-mt skipped (no nightly toolchain); the app falls back to pkg-st. To build it: rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown'
    }
  }
} finally {
  $env:RUSTFLAGS = $saved
}
