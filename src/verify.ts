import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { digest, environment, local, pin, revision, root, type Revision, type Source } from "./environment.ts"
import { compile, run } from "./sandbox.ts"

export type Challenge = Source & { targets: string[] }
export type AuditInput = { targets?: string[]; challenge?: string }
const allowed = ["propext", "Classical.choice", "Quot.sound"]
const kernels = [["leanchecker", "--silent", "--from-export"], ["lean4lean", "--import"]]
const inventory = z.object({ roots: z.array(z.string()), theorems: z.array(z.string()) })
const report = z.object({ axioms: z.array(z.string()), visited: z.number().int().positive(), mismatch: z.string(),
  forbidden: z.array(z.string()), statements: z.array(z.object({ name: z.string(), type: z.string() })).min(1) })
type Status = "verified" | "audited" | "incomplete" | "rejected"
type Evidence = {
  status: Status; rev: string; targets: string[]; roots: string[]; axioms: string[]
  holes: string[]; diagnostics: string[]; kernels: string[]; visited: number
  environment: string; challenge: string | null; exportHash: string | null
  policy: string; receipt: string | null; ms: number
  statements: {name: string; type: string}[]
  scope: "exported-declarations"
}

async function hashFile(path: string) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

async function policyHash() {
  const manifest = await readFile(join(local, "helpers.sha256"), "utf8")
  const inputs = ["lean/Export.lean", "lean/Audit.lean", ".local/bin/Export", ".local/bin/Audit",
    "lean/Admissions.lean", ".local/bin/Admissions.so",
    "scripts/guard.c", ".local/bin/guard",
    ...kernels.map(([bin]) => `.local/elan/toolchains/leanprover--lean4---v4.36.0/bin/${bin}`)]
  for (const path of inputs) {
    const sha = await hashFile(join(root, path))
    if (!manifest.split("\n").includes(`${sha}  ${path}`))
      throw Error(`Stale ${path}; rerun bash scripts/helpers.sh`)
  }
  return digest(JSON.stringify([pin, manifest, kernels, allowed]))
}

class Rejected extends Error {
  transient = false
}

async function build(base: string, kind: "solution" | "challenge", rev: Revision, signal: AbortSignal) {
  const work = join(base, `${kind}-build`)
  const clean = join(base, `${kind}-export`)
  await mkdir(work)
  await mkdir(clean)
  await writeFile(join(work, "Scratch.lean"), rev.text)
  const result = await compile(rev.env, work, "Scratch.lean", join(clean, "Scratch.olean"), signal, kind === "solution")
  let failed = false, transient = false
  const diagnostics = result.stderr.split("\n").filter(Boolean).map(line => {
    try {
      const d = JSON.parse(line)
      if (!d.severity || typeof d.data !== "string") return line
      if (d.severity === "error") {
        failed = true
        if (d.kind === "LeanTools.admission") transient = true
      }
      const loc = d.pos ? d.pos.line > rev.lines ?
        `line ${d.pos.line - rev.lines}, column ${d.pos.column + 1}` : `import ${d.pos.line}` : ""
      return `${d.severity}${loc ? ` (${loc})` : ""}: ${d.data}`
    } catch { return line }
  })
  if (result.code) {
    const reason = `${kind} compilation: ${diagnostics.join("\n") || `exit ${result.code}`}`
    if (kind === "solution" && failed) throw Object.assign(new Rejected(reason),{transient})
    throw Error(reason)
  }
  const exported = await run(rev.env, ["/helpers/Export"], signal,
    { work: clean, output: join(base, "proof", `${kind}.ndjson`) })
  if (exported.code) throw Error(`${kind} export failed: ${exported.stderr}`)
  return { ...inventory.parse(JSON.parse(exported.stderr)), diagnostics }
}

export class Verifier {
  #receipts = new Map<string, { evidence: Evidence; lean: string }>()
  #challenges: Map<string, Challenge>
  #project: string
  constructor(project: string, challenges: Record<string, Challenge>) {
    this.#project = project
    this.#challenges = new Map(Object.entries(structuredClone(challenges)))
  }

  async verify(rev: Revision, input: AuditInput, signal: AbortSignal): Promise<Evidence> {
    const start = performance.now()
    const evidence: Evidence = {
      status: "incomplete", rev: rev.rev, environment: rev.env.id, challenge: null,
      scope: "exported-declarations",
      policy: "", targets: [], roots: [], holes: [], diagnostics: [], kernels: [], statements: [],
      axioms: [], visited: 0, receipt: null, exportHash: null, ms: 0
    }
    signal.throwIfAborted()
    const base = await mkdtemp(join(local, "audit-"))
    try {
      const work = join(base, "proof")
      await mkdir(work)
      evidence.policy = await policyHash()
      const spec = input.challenge === undefined ? undefined : this.#challenges.get(input.challenge)
      if (input.challenge !== undefined && !spec) throw Error("Unknown trusted challenge")
      if (spec && input.targets) throw Error("Challenge determines its own targets")
      const submitted = await build(base, "solution", rev, signal)
      evidence.diagnostics = submitted.diagnostics
      evidence.roots = submitted.roots
      evidence.targets = [...(spec?.targets ?? input.targets ?? submitted.theorems)]
      if (!evidence.targets.length || evidence.targets.some(t => !submitted.theorems.includes(t)))
        throw new Rejected("Require nonempty theorem targets declared in this submission")
      const trusted = spec && revision(this.#project, spec)
      if (spec && trusted) {
        evidence.challenge = digest(JSON.stringify([input.challenge, trusted.rev, spec.targets]))
        const reference = await build(base, "challenge", trusted, signal)
        if (spec.targets.some(t => !reference.theorems.includes(t)))
          throw Error("Missing trusted challenge theorem")
      }
      await writeFile(join(work, "audit.json"), JSON.stringify({ roots: evidence.roots, targets: evidence.targets }))
      // The checker processes see only exports, no project, candidate files or arbitrary plugins.
      const isolated = { id: rev.env.id, libs: [] }
      const audit = await run(isolated, ["/helpers/Audit"], signal, { work })
      if (audit.code) throw Error(`Dependency audit failed: ${audit.stderr}`)
      const { axioms, mismatch, visited, statements, forbidden } = report.parse(JSON.parse(audit.stdout))
      evidence.axioms = axioms.sort()
      evidence.statements = statements
      evidence.visited = visited
      if (axioms.includes("sorryAx")) evidence.holes.push("sorryAx")
      if (forbidden.length) throw new Rejected(`Disallowed dependencies: ${forbidden.join(", ")}`)
      if (mismatch) throw new Rejected(mismatch)
      const path = "solution.ndjson"
      evidence.exportHash = await hashFile(join(work, path))
      for (const kernel of kernels) {
        const result = await run(isolated, [...kernel, path], signal, { work })
        if (result.code) throw Error(`${kernel[0]} failed (${result.code}): ${result.stderr}\n${result.stdout}`)
        evidence.kernels.push(kernel[0])
      }
      for (const input of trusted ? [rev,trusted] : [rev])
        if (environment(this.#project, input.profile).id !== input.env.id) throw Error("Stale environment")
      signal.throwIfAborted()
      evidence.status = spec ? "verified" : "audited"
      evidence.receipt = digest(randomUUID() + JSON.stringify(evidence))
    } catch (e) {
      signal.throwIfAborted()
      if (e instanceof Rejected && e.transient) evidence.holes.push("transient sorryAx")
      evidence.diagnostics.push(e instanceof Error ? e.message : String(e))
      evidence.status = e instanceof Rejected ? "rejected" : "incomplete"
    } finally {
      await rm(base, { recursive: true, force: true })
    }
    signal.throwIfAborted()
    evidence.ms = Math.round(performance.now() - start)
    if (evidence.receipt) this.#receipts.set(evidence.receipt, { evidence: structuredClone(evidence), lean: rev.text })
    return evidence
  }

  present({ receipt, summary, latex }: { receipt: string; summary?: string; latex?: string }) {
    const record = this.#receipts.get(receipt)
    if (!record) throw Error("Unknown, altered or expired Lean receipt")
    const { lean, evidence: e } = record
    const fence = "`".repeat([...lean.matchAll(/`+/g)].reduce((n,m) => Math.max(n,m[0].length+1),3))
    const escape = (s: string) => s.replace(/[\\`*_{}[\]()<>#+!|~$]/g, "\\$&").replace(/\s+/g, " ")
    const markdown = [
      `**Lean 4.36.0 · ${e.status}** — ${e.targets.map(escape).join(", ")}`,
      `${e.kernels.join(" + ")} · ${e.visited} exported declarations checked · no admitted dependencies`,
      `Axioms: ${e.axioms.join(", ") || "none"} · ${e.challenge ? `matched challenge \`${e.challenge}\`` : "no independent statement comparison"}`,
      `Revision: \`${e.rev}\` · environment: \`${e.environment}\` · policy: \`${e.policy}\``,
      `Checked export: \`${e.exportHash}\` · kernel types in \`evidence.statements\``,
      `**Submitted source** (for reference; not a source-to-export attestation)\n\n${fence}lean\n${lean}${fence}`,
      `Receipt: \`${receipt}\``,
      ...(summary ? [`**Informal explanation** — ${escape(summary)}`] : []),
      ...(latex ? [`**Informal notation**\n\n$$\n${latex.replace(/\$\$/g, "\\$\\$")}\n$$`] : [])
    ].join("\n\n")
    return { status: e.status, markdown, latex: latex ?? null, lean, evidence: structuredClone(e) }
  }
}
