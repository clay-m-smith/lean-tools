#!/usr/bin/env bash
# Source this in project scripts only. Never change the user's toolchain.
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
export ROOT
export HOME="$ROOT/.local/home" ELAN_HOME="$ROOT/.local/elan" MATHLIB_CACHE_DIR="$ROOT/.local/cache"
export XDG_CACHE_HOME="$HOME/.cache" XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
build_node=$(command -v node)
export PATH="$ELAN_HOME/bin:/usr/bin:/bin"
unset LEAN_PATH LEAN_SYSROOT LEAN_SRC_PATH LAKE_HOME ELAN_TOOLCHAIN

# Share native scratch selection without changing the caller's OpenCode session.
build_scratch() {
  mkdir -p "$ROOT/.local"
  case "$(stat -f -c %T "$ROOT/.local")" in
    tmpfs|ramfs) echo "Lean installation requires disk-backed .local" >&2; return 1 ;;
  esac
  build_tmp=$(cd "$ROOT" && NODE_DISABLE_COMPILE_CACHE=1 "$build_node" --input-type=module -e '
    import {mkdtempSync} from "node:fs"
    import {join} from "node:path"
    import {scratch} from "./src/scratch.ts"
    process.stdout.write(mkdtempSync(join(scratch(), "build-")))
  ') || return 1
  trap 'rm -rf -- "$build_tmp"' EXIT
  export TMPDIR="$build_tmp" TMP="$build_tmp" TEMP="$build_tmp"
}

# TMPDIR may be on a different device. Only rename a fully copied file
# on the destination filesystem; never truncate an installed helper in use.
publish() (
  stage=$(mktemp -- "$2.XXXXXXXX") || exit 1
  trap 'rm -f -- "$stage"' EXIT
  cp --preserve=mode -- "$1" "$stage" && mv -fT -- "$stage" "$2"
)
