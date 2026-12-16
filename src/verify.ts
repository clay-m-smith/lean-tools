import { createHash, randomUUID } from "node:crypto"
import { link, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises"
import { scratch } from "./scratch.ts"
import { join } from "node:path"
import { z } from "zod"
import { digest, environment, local, pin, revision, root, type Revision, type Source } from "./environment.ts"
import { compile, run } from "./sandbox.ts"
import { allowedAxioms } from "./bundle-schema.ts"

export type Challenge = Source & { targets: string[]; publish?: boolean }
export type AuditInput = { targets?: string[]; challenge?: string; against?: string; order?: number[] }
const kernels = [["leanchecker", "--silent", "--from-export"], ["lean4lean", "--import"]]
const inventory = z.object({ roots: z.array(z.string()), theorems: z.array(z.string()) })
const report = z.object({ axioms: z.array(z.string()), visited: z.number().int().positive(), mismatch: z.string(),
  matched: z.boolean(), reduced: z.array(z.string()),
  forbidden: z.array(z.string()), statements: z.array(z.object({ name: z.string(), type: z.string() })).min(1) })
type Status = "verified" | "audited" | "incomplete" | "rejected"
export type Evidence = {
  status: Status; rev: string; targets: string[]; roots: string[]; axioms: string[]
  holes: string[]; diagnostics: string[]; kernels: string[]; visited: number
  environment: string; challenge: string | null; exportHash: string | null
  comparison: { receipt: string; exportHash: string; order: number[] | null; reduced: string[] } | null
  policy: string; receipt: string | null; ms: number
  statements: {name: string; type: string}[]
  scope: "exported-declarations"
}

export async function hashFile(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const file = await open(path, "r")
  try {
    // update consumes the bytes synchronously. Reuse storage, never a digest:
    // each policy check must still read every byte of the current files.
    const hash = createHash("sha256")
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      signal.throwIfAborted()
      const {bytesRead} = await file.read(buffer, 0, buffer.length, null)
      signal.throwIfAborted()
      if (!bytesRead) return hash.digest("hex")
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    await file.close()
  }
}

export async function policyHash(signal: AbortSignal) {
  const manifest = await readFile(join(local, "helpers.sha256"), {encoding:"utf8", signal})
  const inputs = ["lean/Export.lean", "lean/Audit.lean", ".local/bin/Export", ".local/bin/Audit",
    "lean/Admissions.lean", ".local/bin/Admissions.so",
    "scripts/guard.c", ".local/bin/guard",
    ...kernels.map(([bin]) => `.local/elan/toolchains/leanprover--lean4---v4.36.0/bin/${bin}`)]
  for (const path of inputs) {
    const sha = await hashFile(join(root, path), signal)
    if (!manifest.split("\n").includes(`${sha}  ${path}`))
      throw Error(`Stale ${path}; rerun bash scripts/helpers.sh`)
  }
  return digest(JSON.stringify([pin, manifest, kernels, allowedAxioms, digest(witnessHelper)]))
}

// Interpreted in a fresh, project-free sandbox. Bind the exact bytes executed,
// not a second read of a potentially changed helper.
export const witnessHelper = await readFile(join(root, "lean/Witness.lean"), "utf8")

class Rejected extends Error {
  transient = false
}

async function build(base: string, kind: "solution" | "challenge",
    rev: Pick<Revision, "env" | "text" | "lines">, signal: AbortSignal, replay = false) {
  const work = join(base, `${kind}-build`)
  const clean = join(base, `${kind}-export`)
  await mkdir(work)
  await mkdir(clean)
  await writeFile(join(work, "Scratch.lean"), rev.text)
  const result = await compile(rev.env, work, "Scratch.lean", join(clean, "Scratch.olean"), signal, kind === "solution" || replay)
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
  #receipts = new Map<string, { evidence: Evidence; source: Omit<Revision,"env">; challenge?: string }>()
  #challenges: Map<string, Challenge>
  #project: string
  constructor(project: string, challenges: Record<string, Challenge>) {
    this.#project = project
    this.#challenges = new Map(Object.entries(structuredClone(challenges)))
  }

  record(receipt: string) {
    const record = this.#receipts.get(receipt)
    if (!record) throw Error("Unknown, altered or expired Lean receipt")
    const {evidence, source, challenge} = structuredClone(record)
    const env = environment(this.#project, source.profile)
    if (env.id !== evidence.environment) throw Error("Stale original environment")
    return { evidence, source:{...source, env}, challenge }
  }

  clear() { this.#receipts.clear() }

  async verify(source: Revision, request: AuditInput, signal: AbortSignal, checkedExport?: string): Promise<Evidence> {
    const start = performance.now()
    // Bind the compiler, comparison and eventual receipt to the same inputs,
    // even when a direct caller reuses mutable request objects during an await.
    const rev = structuredClone(source)
    const input = structuredClone(request)
    const evidence: Evidence = {
      status: "incomplete", rev: rev.rev, environment: rev.env.id, challenge: null, comparison: null,
      scope: "exported-declarations",
      policy: "", targets: [], roots: [], holes: [], diagnostics: [], kernels: [], statements: [],
      axioms: [], visited: 0, receipt: null, exportHash: null, ms: 0
    }
    signal.throwIfAborted()
    const base = await mkdtemp(join(scratch(), "audit-"))
    try {
      const work = join(base, "proof")
      await mkdir(work)
      evidence.policy = await policyHash(signal)
      const spec = input.challenge === undefined ? undefined : this.#challenges.get(input.challenge)
      if (input.challenge !== undefined && !spec) throw Error("Unknown trusted challenge")
      const original = input.against === undefined ? undefined : this.#receipts.get(input.against)
      if (input.against !== undefined && !original) throw Error("Unknown, altered or expired Lean receipt")
      if (Number(!!spec) + Number(!!original) + Number(!!input.targets) > 1)
        throw Error("Choose just one of targets, challenge or against")
      if (input.order && !original) throw Error("A binder order requires an original receipt")
      const trusted = spec ? revision(this.#project, spec) : original && {
        ...original.source, env: environment(this.#project, original.source.profile)
      }
      if (original && (original.evidence.policy !== evidence.policy ||
          original.evidence.environment !== trusted?.env.id)) throw Error("Stale original policy or environment")
      const submitted = await build(base, "solution", rev, signal)
      evidence.diagnostics = submitted.diagnostics
      evidence.roots = submitted.roots
      evidence.targets = [...(spec?.targets ?? original?.evidence.targets ?? input.targets ?? submitted.theorems)]
      if (!evidence.targets.length || new Set(evidence.targets).size !== evidence.targets.length ||
          evidence.targets.some(t => !submitted.theorems.includes(t)))
        throw new Rejected("Require distinct nonempty theorem targets declared in this submission")
      if (trusted) {
        if (spec && "rev" in trusted)
          evidence.challenge = digest(JSON.stringify([input.challenge, trusted.rev, spec.targets]))
        // Compiler and exporter errors can quote arbitrary fragments of a
        // private contract. Redact before evidence is hashed or serialized.
        const reference = await build(base, "challenge", trusted, signal, !!original).catch(error => {
          signal.throwIfAborted()
          if (spec && !spec.publish) throw Error("Private owner challenge failed to build")
          throw error
        })
        if (evidence.targets.some(t => !reference.theorems.includes(t))) throw Error("Missing reference theorem")
        // Do not retain giant exports or trust re-elaboration of the same source.
        // Require byte identity with what both kernels actually checked.
        if (original && await hashFile(join(work, "challenge.ndjson"), signal) !== original.evidence.exportHash)
          throw Error("Original export could not be reproduced exactly")
      }
      await writeFile(join(work, "audit.json"), JSON.stringify({
        roots: evidence.roots, targets: evidence.targets, reference: !!trusted, receipt: !!original, order: input.order ?? null
      }))
      // The checker processes see only exports, no project, candidate files or arbitrary plugins.
      const isolated = { id: rev.env.id, libs: [] }
      const audit = await run(isolated, ["/helpers/Audit"], signal, { work })
      if (audit.code) throw Error(`Dependency audit failed: ${audit.stderr}`)
      const { axioms, mismatch, matched, reduced, visited, statements, forbidden } = report.parse(JSON.parse(audit.stdout))
      evidence.axioms = axioms.sort()
      evidence.statements = statements
      evidence.visited = visited
      if (axioms.includes("sorryAx")) evidence.holes.push("sorryAx")
      if (forbidden.length) throw new Rejected(`Disallowed dependencies: ${forbidden.join(", ")}`)
      if (mismatch) throw new Rejected(mismatch)
      if (matched !== !!trusted) throw Error("Missing or unexpected statement comparison")
      const path = "solution.ndjson"
      evidence.exportHash = await hashFile(join(work, path), signal)
      for (const kernel of kernels) {
        const result = await run(isolated, [...kernel, path], signal, { work })
        if (result.code) throw Error(`${kernel[0]} failed (${result.code}): ${result.stderr}\n${result.stdout}`)
        evidence.kernels.push(kernel[0])
      }
      if (await policyHash(signal) !== evidence.policy) throw Error("Verifier policy mismatch after replay")
      for (const input of trusted ? [rev,trusted] : [rev])
        if (environment(this.#project, input.profile).id !== input.env.id) throw Error("Stale environment")
      // Only the private bundle verifier asks to retain the exact checked bytes
      // for a second, read-only comparison. Never accept paths in tool input.
      if (checkedExport) await link(join(work, path), checkedExport)
      signal.throwIfAborted()
      evidence.status = spec ? "verified" : "audited"
      if (original) evidence.comparison = {
        receipt: input.against!, exportHash: original.evidence.exportHash!, order: input.order ?? null, reduced
      }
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
    if (evidence.receipt) {
      // Do not retain a copy of every project file stamp per receipt.
      const {env, ...source} = rev
      this.#receipts.set(evidence.receipt, {evidence:structuredClone(evidence), source, challenge:input.challenge})
    }
    return evidence
  }

  present({ receipt, summary, latex }: { receipt: string; summary?: string; latex?: string }) {
    const record = this.#receipts.get(receipt)
    if (!record) throw Error("Unknown, altered or expired Lean receipt")
    const { source: { text: lean }, evidence: e } = record
    const fence = "`".repeat([...lean.matchAll(/`+/g)].reduce((n,m) => Math.max(n,m[0].length+1),3))
    const escape = (s: string) => s.replace(/[\\`*_{}[\]()<>#+!|~$]/g, "\\$&").replace(/\s+/g, " ")
    const markdown = [
      `**Lean 4.36.0 · ${e.status}** — ${e.targets.map(escape).join(", ")}`,
      `${e.kernels.join(" + ")} · ${e.visited} exported declarations checked · no admitted dependencies`,
      `Axioms: ${e.axioms.join(", ") || "none"} · ${e.challenge ? `matched challenge \`${e.challenge}\`` : "no independent challenge"}`,
      ...(e.comparison ? [`Matched original receipt \`${e.comparison.receipt}\` (export \`${e.comparison.exportHash}\`) · ` +
        (e.comparison.order ? `binder order [${e.comparison.order.join(", ")}]` : "original binder order") +
        (e.comparison.reduced.length ? ` · conclusion β/ζ reduction: ${e.comparison.reduced.map(escape).join(", ")}` : " · α-equivalence")] : []),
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
