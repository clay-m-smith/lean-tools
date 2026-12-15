import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, realpathSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const root = fileURLToPath(new URL("../", import.meta.url))
export const local = join(root, ".local")
export const sysroot = join(local, "elan/toolchains/leanprover--lean4---v4.36.0")
export const pin = "leanprover/lean4:v4.36.0"
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
export const profiles = {
  core: ["Lean"],
  project: ["Lean"],
  radar: [
    "Lean", "Mathlib.Analysis.Matrix.PosDef", "Mathlib.LinearAlgebra.Matrix.Trace",
    "Mathlib.Analysis.Fourier.FourierTransform", "Mathlib.Analysis.Convex.Basic",
    "Mathlib.Probability.Moments.Basic", "Mathlib.Tactic.Linarith", "Mathlib.Tactic.Positivity"
  ],
  mathlib: ["Lean", "Mathlib"]
}
export type Profile = keyof typeof profiles
export type Source = { code: string; profile?: Profile; imports?: string[] }
export type Revision = ReturnType<typeof revision>
export type ProjectFile = { path: string; stamp: string }
export type Environment = { id: string; libs: string[]; projectFiles?: ProjectFile[] }

// Only mount prebuilt package libraries. Never run a project's Lake file or
// follow a project-controlled symlink out of the authorized library tree.
function library(dir: string, parent: string) {
  const canonical = realpathSync(dir)
  if (dir !== canonical || !canonical.startsWith(parent + "/"))
    throw Error(`Unsafe library: ${dir}`)
  return canonical
}

export function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true })
  return [file, stat.dev, stat.ino, stat.ctimeNs, stat.size].join(":")
}

export function projectInputs(dir: string, files: ProjectFile[], prefix = "") {
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name)
    const stat = lstatSync(file)
    const path = join(prefix, name)
    if (stat.isDirectory()) projectInputs(file, files, path)
    else if (!stat.isFile()) throw Error("Only regular files are permitted in a project library")
    else if (/\.(?:olean(?:\.private|\.server)?|ilean|ir(?:\.sig)?)$/.test(file))
      files.push({ path, stamp: stamp(file) })
  }
}

export function environment(project: string, profile: Profile): Environment {
  if (!existsSync(join(sysroot, "bin/lean"))) throw Error("Missing Lean 4.36.0. Run npm run provision.")
  const libs: string[] = []
  const inputs = [pin, ...["lean", "leanchecker", "lean4lean"].map(bin => stamp(join(sysroot,"bin",bin))),
    stamp(join(sysroot, "lib/lean/Init.olean"))]
  const projectFiles: ProjectFile[] = []
  if (profile !== "core") {
    const base = join(local, "mathlib4")
    const manifest = join(local, "path")
    if (!existsSync(manifest)) throw Error("Mathlib cache not ready. Run npm run provision.")
    // A checkout can change the detached revision without touching any
    // compiled module. Include that input in local freshness checks too.
    const head = join(base, ".git/HEAD")
    if (existsSync(head)) inputs.push(stamp(head))
    inputs.push(stamp(manifest), stamp(join(base, "lake-manifest.json")))
    for (const path of readFileSync(manifest, "utf8").trim().split(":")) {
      const dir = resolve(base, path)
      if (dir === join(sysroot, "lib/lean") || !path || !existsSync(dir)) continue
      libs.push(library(dir, base))
    }
    inputs.push(stamp(join(base, ".lake/build/lib/lean/Mathlib.olean")))
  }
  if (profile === "project") {
    const path = join(project, "lean-toolchain")
    if (existsSync(path) && (!lstatSync(path).isFile() || readFileSync(path, "utf8").trim() !== pin))
      throw Error(`Project requires a different Lean version; expected ${pin}`)
    const projectLib = join(project, ".lake/build/lib/lean")
    if (existsSync(projectLib)) {
      const verified = library(projectLib, project)
      projectInputs(projectLib, projectFiles)
      if (projectFiles.length) libs.push(verified)
    }
  }
  return { libs, projectFiles, id: digest(JSON.stringify([project, profile, libs, inputs, projectFiles])) }
}

export function revision(project: string, input: Source) {
  // UTF-8 encoding would silently alias an unpaired surrogate with U+FFFD.
  if (!input.code.isWellFormed()) throw Error("Invalid Unicode source: unpaired surrogate")
  const profile = input.profile ?? "core"
  const imports = [...new Set([...profiles[profile], ...input.imports ?? []])]
  if (imports.some(m => !/^[\p{L}_][\p{L}\p{N}_']*(?:\.[\p{L}_][\p{L}\p{N}_']*)*$/u.test(m)))
    throw Error("Pass dotted Lean module names in imports")
  const env = environment(project, profile)
  const prefix = imports.map(m => `import ${m}\n`).join("")
  const code = input.code
  const text = prefix + code.replaceAll("\r\n", "\n") + "\n"
  const key = digest(JSON.stringify([env.id, imports]))
  const extraImports = imports.slice(profiles[profile].length)
  // Preserve the submitted bytes for portable hashes. Distinct line endings
  // must not overwrite another revision's source in the same live session.
  return { env, profile, prefix, key, code, text, extraImports, lines: imports.length,
    rev: digest(key + prefix + code + "\n") }
}

// A proof edit changes neither the imports nor the dependency snapshot.
export function withText(original: Revision, text: string): Revision {
  // Edits operate on already normalized compiler input. Escape a residual
  // CRLF (from CR CR LF) so that submitting the draft normalizes exactly once.
  const code = text.slice(original.prefix.length, -1).replaceAll("\r\n", "\r\r\n")
  return { ...original, text, code, rev: digest(original.key + original.prefix + code + "\n") }
}
