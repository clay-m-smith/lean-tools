#!/usr/bin/env bash
# Source this in project scripts only. Never change the user's toolchain.
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
export ROOT
export HOME="$ROOT/.local/home" ELAN_HOME="$ROOT/.local/elan" MATHLIB_CACHE_DIR="$ROOT/.local/cache"
export XDG_CACHE_HOME="$HOME/.cache" XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
export PATH="$ELAN_HOME/bin:/usr/bin:/bin"
unset LEAN_PATH LEAN_SYSROOT LEAN_SRC_PATH LAKE_HOME ELAN_TOOLCHAIN

# Build subprocesses (including the C compiler) inherit a private disk directory.
build_scratch() {
  mkdir -p "$ROOT/.local"
  case "$(stat -f -c %T "$ROOT/.local")" in
    tmpfs|ramfs) echo "Lean build requires disk-backed .local" >&2; return 1 ;;
  esac
  build_tmp=$(mktemp -d "$ROOT/.local/build.XXXXXXXX")
  trap 'rm -rf -- "$build_tmp"' EXIT
  export TMPDIR="$build_tmp" TMP="$build_tmp" TEMP="$build_tmp"
}
