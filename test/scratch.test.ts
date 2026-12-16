import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { lstatSync, statfsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { local, root } from "../src/environment.ts"
import { scratch } from "../src/scratch.ts"

test("native and build scratch select the same disk directory and release each build", async t => {
  const base = await mkdtemp(join(scratch(), "scratch-test-"))
  t.after(() => rm(base, {recursive:true, force:true}))
  const disk = join(base, "disk")
  await mkdir(join(disk, "child"), {recursive:true})
  await symlink(join(disk, "child"), join(base, "link"))

  const fallback = join(local, "scratch")
  const original = process.env.TMPDIR
  try {
    delete process.env.TMPDIR
    assert.equal(scratch(), fallback)
    assert.equal(lstatSync(fallback).mode & 0o777, 0o700)
    const ram = ["/dev/shm", "/tmp"].filter(path =>
      [0x01021994, 0x858458f6].includes(statfsSync(path).type >>> 0))
    for (const path of ["relative", join(base, "missing"), ...ram]) {
      process.env.TMPDIR = path
      assert.equal(scratch(), fallback)
      assert.equal(process.env.TMPDIR, path)
    }
    // Lexically removing ".." would select base, not the mount we checked.
    process.env.TMPDIR = `${base}/link/..`
    assert.equal(scratch(), disk)
  } finally {
    if (original === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = original
  }
  for (const status of [0, 17]) {
    const run = spawnSync("bash", ["-ec", `
      source scripts/env.sh
      build_scratch
      test "$TMPDIR" = "$TMP" && test "$TMP" = "$TEMP" || exit 1
      printf '%s' "$TMPDIR"
      echo old > "$1/installed"
      echo new > "$TMPDIR/intermediate"
      # Simulate a copy failure after the first bytes reached staging.
      cp() { echo partial > "\${!#}"; return 23; }
      if publish "$TMPDIR/intermediate" "$1/installed"; then exit 2; fi
      test "$(cat "$1/installed")" = old
      unset -f cp
      publish "$TMPDIR/intermediate" "$1/installed"
      test "$(cat "$1/installed")" = new
      rm "$1/installed"
      exit ${status}
    `, "build-test", disk], {cwd:root, env:{...process.env, TMPDIR:disk}, encoding:"utf8"})
    assert.equal(run.status, status, run.stderr)
    assert.ok(run.stdout.startsWith(`${disk}/build-`))
    assert.deepEqual(await readdir(disk), ["child"])
  }
})
