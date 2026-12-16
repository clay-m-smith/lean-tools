import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { scratch } from "./scratch.ts"
import { dirname, join } from "node:path"
import { constants, copyFileSync, createWriteStream, lstatSync, mkdirSync, mkdtempSync, rmSync, statfsSync } from "node:fs"
import { budget, capacity } from "./capacity.ts"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { local, stamp, sysroot, type Environment } from "./environment.ts"

type Access = { work?: string; privateBytes?: number; scratchBytes?: number; protocol?: boolean }

// Reserve space for concurrent workers and the checkers which decode
// exports. These are host safety budgets, never per-message truncation.
function limits() {
  const fs = statfsSync(scratch())
  const cap = budget()
  if (cap.privateBytes < 1024 || !cap.text || !cap.scratch)
    throw Error("Insufficient host memory for Lean")
  // One snapshot + solution and challenge exports and compiled modules.
  const disk = Math.floor(fs.bavail * fs.bsize / (10 * capacity.limit))
  return { ...cap, disk, file: Math.min(cap.privateBytes, disk) }
}

export function snapshot(env: Environment, source: string, remaining = limits().disk) {
  const dir = mkdtempSync(join(scratch(), "library-"))
  try {
    for (const file of env.projectFiles!) {
      const from = join(source, file.path), to = join(dir, file.path)
      mkdirSync(dirname(to), { recursive: true })
      if (stamp(from) !== file.stamp) throw Error("Project library changed before snapshot")
      // FICLONE may fall back to copying. Reserve the full logical size
      // before starting each copy, even when the source is sparse.
      remaining -= lstatSync(from).size
      if (remaining < 0) throw Error("Project snapshot exceeded host safety capacity")
      copyFileSync(from, to, constants.COPYFILE_FICLONE)
      if (stamp(from) !== file.stamp) throw Error("Project library changed during snapshot")
    }
    return dir
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
}

// One PID and network namespace per worker/run. The candidate only ever
// sees its own scratch directory and read-only compilers and libraries.
export function spawnLean(env: Environment, cmd: string[], access: Access = {}) {
  const cap = limits()
  const size = String(access.scratchBytes ?? cap.scratch)
  const args = [
    "--unshare-all", "--unshare-user", "--disable-userns", "--as-pid-1", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    "--clearenv", "--ro-bind", "/usr/lib", "/usr/lib", "--ro-bind", "/usr/bin", "/usr/bin",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64", "--symlink", "usr/bin", "/bin",
    "--ro-bind", "/usr/share/zoneinfo/UTC", "/etc/localtime",
    "--proc", "/proc", "--dev", "/dev", "--size", size, "--tmpfs", "/tmp",
    "--size", size, "--tmpfs", "/dev/shm", "--remount-ro", "/dev",
    "--ro-bind", sysroot, "/lean", "--ro-bind", join(local, "bin"), "/helpers",
    "--setenv", "LEAN_SYSROOT", "/lean",
    "--setenv", "PATH", "/lean/bin:/usr/bin", "--setenv", "HOME", "/tmp",
    "--setenv", "LEAN_ABORT_ON_PANIC", "1", "--setenv", "LAKE", "/unavailable",
    "--setenv", "LANG", "C.UTF-8"
  ]
  let copy: string | undefined
  const paths = env.libs.map((dir, i) => {
    const name = `/lib${i}_lean`
    if (env.projectFiles?.length && i === env.libs.length - 1) {
      copy = snapshot(env, dir)
      dir = copy
    }
    args.push("--ro-bind", dir, name)
    return name
  })
  if (access.work) args.push("--ro-bind", access.work, "/work")
  else args.push("--size", size, "--tmpfs", "/work")
  // Interactive versions, including rejected simplification trials, share a
  // worker. They must not leave files for the next version. Fresh compiler
  // sandboxes still need their own writable /tmp for the module artifact.
  if (access.protocol) args.push("--remount-ro", "/tmp", "--remount-ro", "/dev/shm", "--remount-ro", "/work",
    "--setenv", "LEAN_TOOLS_SINGLE_DOCUMENT", "1")
  args.push("--remount-ro", "/", "--chdir", "/work", "--setenv", "LEAN_PATH", ["/lean/lib/lean", "/work", ...paths].join(":"))
  const cleanup = () => { if (copy) rmSync(copy, { recursive: true, force: true }) }
  try {
    const child = spawn("/usr/bin/bwrap", [...args, "--", "/helpers/guard",
      String(access.privateBytes ?? cap.privateBytes), access.protocol ? "1" : "0", ...cmd],
      { env: {}, stdio: "pipe" })
    child.once("close", cleanup)
    return child
  } catch (e) {
    cleanup()
    throw e
  }
}

export function finished(child: ChildProcessWithoutNullStreams) {
  return new Promise<number | null>(resolve => child.once("close", resolve))
}

export async function run(env: Environment, cmd: string[], signal: AbortSignal,
    options: Access & { output?: string; budget?: number } = {}) {
  signal.throwIfAborted()
  const cap = limits()
  const child = spawnLean(env, cmd, options)
  const exit = finished(child)
  const kill = () => { child.kill("SIGKILL") }
  signal.addEventListener("abort", kill, { once: true })
  let error: Error | undefined
  child.on("error", e => { error = e })
  if (!child.stdin || !child.stdout || !child.stderr) {
    kill()
    signal.removeEventListener("abort", kill)
    await exit
    throw error ?? Error("Could not open Lean process pipes")
  }
  child.stdin.end()
  let stderr = "", stdout = ""
  const fail = (e: Error) => {
    error ??= e
    kill()
  }
  const capture = async (stream: NodeJS.ReadableStream, set: (value: string) => void) => {
    let remaining = options.budget ?? cap.text
    let text = ""
    stream.setEncoding("utf8")
    for await (const chunk of stream) {
      remaining -= Buffer.byteLength(chunk)
      if (remaining < 0) throw Error("Lean output exceeded host safety capacity")
      text += chunk
    }
    set(text)
  }
  const errors = capture(child.stderr, text => { stderr = text }).catch(fail)
  let remaining = options.budget ?? cap.file
  const write = options.output
    ? pipeline(child.stdout, new Transform({
        transform(chunk, _, cb) {
          remaining -= chunk.length
          if (remaining < 0) cb(Error("Lean export exceeded host safety capacity"))
          else cb(null, chunk)
        }
      }), createWriteStream(options.output, { flags: "wx" })).catch(fail)
    : capture(child.stdout, text => { stdout = text }).catch(fail)
  try {
    const code = await exit
    await Promise.all([write, errors])
    signal.throwIfAborted()
    if (error) throw error
    if (code === null) throw Error(`${cmd[0]} terminated: ${stderr}`)
    return { code, stderr, stdout }
  } finally {
    signal.removeEventListener("abort", kill)
  }
}

// The compiler cannot write to *any* host path. The artifact stream is
// untrusted and becomes an input only to separate read-only export/check runs.
export async function compile(env: Environment, work: string, name: string, output: string, signal: AbortSignal,
    solution = false) {
  return run(env, ["/bin/sh", "-ec", `
    lean --json -o /tmp/module.olean "$@" >&2
    test -f /tmp/module.olean && test ! -L /tmp/module.olean || exit 1
    exec cat /tmp/module.olean
  `, "compile", ...solution ? ["--plugin=/helpers/Admissions.so"] : [], name], signal, { work, output })
}
