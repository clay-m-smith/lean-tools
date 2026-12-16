import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statfsSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { local } from "./environment.ts"

function onDisk(path: string) {
  const type = statfsSync(path).type >>> 0
  return type !== 0x01021994 && type !== 0x858458f6 // Linux tmpfs, ramfs
}

// Return the exact directory we checked: normalizing `symlink/..` with
// path.join after statfs can otherwise put a new file on a different mount.
// Never change the shared OpenCode process's environment.
export function scratch() {
  const dir = process.env.TMPDIR
  if (dir && isAbsolute(dir)) {
    try {
      const path = realpathSync.native(dir)
      accessSync(path, constants.W_OK | constants.X_OK)
      if (lstatSync(path).isDirectory() && onDisk(path)) return path
    } catch { /* Missing or inaccessible TMPDIR: try the private fallback. */ }
  }
  const fallback = join(local, "scratch")
  mkdirSync(fallback, {recursive:true, mode:0o700})
  const stat = lstatSync(fallback)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    throw Error(`Expected a private, owner-only directory at ${fallback}`)
  if (!onDisk(fallback)) throw Error("Set TMPDIR to a disk-backed directory for Lean scratch")
  return fallback
}
