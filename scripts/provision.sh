#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$ROOT"
build_scratch
mkdir -p .local/{home,logs}
log() { printf '%s (+%ss) %s\n' "$(date -u +%FT%TZ)" "$SECONDS" "$*"; }
log "Provisioning"
if [[ ! -x "$ELAN_HOME/bin/elan" ]]; then
  (
    # A writable TMPDIR need not allow execution. Run the verified
    # installer from a private directory on the installation filesystem.
    installer=$(mktemp -d "$ROOT/.local/installer.XXXXXXXX")
    trap 'rm -rf -- "$installer"' EXIT
    cd "$build_tmp"
    curl -fLsS https://github.com/leanprover/elan/releases/download/v4.5.0/elan-x86_64-unknown-linux-gnu.tar.gz -o elan.tar.gz
    echo '797beeb1244d07a6887942f85b32b5c03339c5a69adbb24ffa6ca747eb6bd5e4  elan.tar.gz' | sha256sum -c -
    tar -xzf elan.tar.gz -C "$installer" elan-init
    "$installer/elan-init" -y --default-toolchain none --no-modify-path
  )
fi
elan --version
elan toolchain install "$(cat lean-toolchain)"
lean --version
lake --version
log "Toolchain ready"
if [[ ! -e .local/mathlib4 ]]; then
  git clone --depth 1 --branch v4.36.0 https://github.com/leanprover-community/mathlib4.git .local/mathlib4
fi
cd .local/mathlib4
test "$(git rev-parse HEAD)" = fc4f59e577feb1a4956671bc04ac18aaaf8cd842
test "$(cat lean-toolchain)" = "$(cat "$ROOT/lean-toolchain")"
log "Requesting prebuilt Mathlib only"
if ! lake exe cache get; then
  log "Mathlib cache retrieval failed. Stopping; no source build."
  exit 1
fi
test -s .lake/build/lib/lean/Mathlib.olean
lake env printenv LEAN_PATH > "$build_tmp/path.new"
# Plain lean never builds missing imports, even if a remote partial cache
# produced the top-level olean.
if ! LEAN_PATH="$(cat "$build_tmp/path.new")" lean --stdin <<<"import Mathlib"; then
  log "Incomplete Mathlib cache. Stopping; no source build."
  exit 1
fi
publish "$build_tmp/path.new" "$ROOT/.local/path"
log "Cache ready"
cd "$ROOT"
PATH="$(dirname "$build_node"):$PATH" bash scripts/helpers.sh
log "Verifier ready"
du -sh "$ROOT"/.local/{elan,mathlib4,cache,home,bin}
