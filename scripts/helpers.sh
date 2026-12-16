#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$ROOT"
build_scratch
mkdir -p .local/bin
for name in Export Audit; do
  lean -c "$build_tmp/$name.c" "lean/$name.lean"
  leanc -O3 -o "$build_tmp/$name.new" "$build_tmp/$name.c" -lLake -lLeanExport
  publish "$build_tmp/$name.new" ".local/bin/$name"
done
for name in Admissions Search Readability; do
  lean -R lean -c "$build_tmp/$name.c" "lean/$name.lean"
  # Resolve Lake.Check.Util from the pinned archive, not the host linker path.
  leanc -shared -fPIC -DLEAN_EXPORTING -O3 -o "$build_tmp/$name.new" "$build_tmp/$name.c" -lLake
  publish "$build_tmp/$name.new" ".local/bin/$name.so"
done
cc -std=c11 -Wall -Wextra -Werror -O2 -o "$build_tmp/guard.new" scripts/guard.c
publish "$build_tmp/guard.new" .local/bin/guard
sha256sum lean/{Export,Audit,Admissions}.lean .local/bin/{Export,Audit,Admissions.so} \
  scripts/guard.c .local/bin/guard \
  .local/elan/toolchains/leanprover--lean4---v4.36.0/bin/{leanchecker,lean4lean} > "$build_tmp/helpers.sha256"
publish "$build_tmp/helpers.sha256" .local/helpers.sha256
