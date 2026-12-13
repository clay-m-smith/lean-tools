#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$ROOT"
mkdir -p .local/bin
for name in Export Audit; do
  lean -c ".local/$name.c" "lean/$name.lean"
  leanc -O3 -o ".local/$name.new" ".local/$name.c" -lLake -lLeanExport
  mv ".local/$name.new" ".local/bin/$name"
done
for name in Admissions Search Readability; do
  lean -R lean -c ".local/$name.c" "lean/$name.lean"
  # Resolve Lake.Check.Util from the pinned archive, not the host linker path.
  leanc -shared -fPIC -DLEAN_EXPORTING -O3 -o ".local/$name.new" ".local/$name.c" -lLake
  mv ".local/$name.new" ".local/bin/$name.so"
done
cc -std=c11 -Wall -Wextra -Werror -O2 -o .local/guard.new scripts/guard.c
mv .local/guard.new .local/bin/guard
sha256sum lean/{Export,Audit,Admissions}.lean .local/bin/{Export,Audit,Admissions.so} \
  scripts/guard.c .local/bin/guard \
  .local/elan/toolchains/leanprover--lean4---v4.36.0/bin/{leanchecker,lean4lean} > .local/helpers.sha256
