import { mkdirSync, statfsSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { local } from "./environment.ts"

// Keep explicit disk-backed per-run TMPDIRs (including native test metrics).
// Do not mutate the OpenCode host environment or expose this path to Lean.
function onDisk(path: string) {
  const type = statfsSync(path).type >>> 0
  return type !== 0x01021994 && type !== 0x858458f6 // Linux tmpfs, ramfs
}

export function scratch() {
  const dir = process.env.TMPDIR
  if (dir && isAbsolute(dir) && onDisk(dir)) return dir
  const fallback = join(local, "scratch")
  mkdirSync(fallback, {recursive:true, mode:0o700})
  if (!onDisk(fallback)) throw Error("Set TMPDIR to a disk-backed directory for Lean scratch")
  return fallback
}
