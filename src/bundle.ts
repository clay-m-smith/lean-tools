import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { scratch } from "./scratch.ts"
import { join } from "node:path"
import { allowedAxioms, bundleHash, bundleSchema, canonical, replayableSchema, replaySchema, type Bundle } from "./bundle-schema.ts"
import { digest, environment, local, pin, profiles, revision, type Profile, type Revision } from "./environment.ts"
import { run, snapshot } from "./sandbox.ts"
import { hashFile, policyHash, Verifier, witnessHelper, type Challenge, type Evidence } from "./verify.ts"

type RecordInput = ReturnType<Verifier["record"]>
type Challenges = Record<string, Challenge>
type Witness = { theoremName: string; witnessCode: string }
type Reference = NonNullable<Bundle["evidence"]["challenge"]>
export type ExportOptions = { original?: Bundle; witness?: Witness | "not-applicable"; analyze?: boolean }

function same(actual: unknown, expected: unknown, field: string) {
  if (canonical(actual) !== canonical(expected)) throw Error(`Bundle ${field} mismatch`)
}

// A challenge or comparison may use a different profile from the proof.
// Keep every environment live until the last asynchronous phase completes.
function environments(project: string, signal: AbortSignal) {
  const seen = new Map<Profile,string>()
  return {
    async inputs(rev: Revision) {
      signal.throwIfAborted()
      const prior = seen.get(rev.profile)
      if (prior && prior !== rev.env.id) throw Error("Stale bundle environment")
      seen.set(rev.profile, rev.env.id)
      return portableInputs(rev, signal)
    },
    check() {
      signal.throwIfAborted()
      for (const [profile, id] of seen)
        if (environment(project, profile).id !== id) throw Error("Stale bundle environment")
    }
  }
}
type Inputs = ReturnType<typeof environments>["inputs"]

// Never resolve a file path supplied by a bundle. Use exactly the library
// inventory permitted by environment() and the compiler's snapshot checks.
async function portableInputs(rev: Revision, signal: AbortSignal) {
  const { profile, env } = rev
  const imports = [...profiles[profile], ...rev.extraImports]
  // Provisioning checks out a detached, pinned release, never a moving branch.
  const mathlibRev = profile === "core" ? "none" :
    (await readFile(join(local, "mathlib4/.git/HEAD"), {encoding:"utf8", signal})).trim()
  if (profile !== "core" && mathlibRev !== "fc4f59e577feb1a4956671bc04ac18aaaf8cd842")
    throw Error("Expected provisioned Mathlib v4.36.0")
  const projectFiles: { path: string; sha256: string }[] = []
  if (env.projectFiles?.length) {
    signal.throwIfAborted()
    const copy = snapshot(env, env.libs.at(-1)!)
    try {
      for (const { path } of env.projectFiles) {
        signal.throwIfAborted()
        projectFiles.push({ path, sha256: await hashFile(join(copy, path), signal) })
      }
    } finally { await rm(copy, { recursive: true, force: true }) }
  }
  const identity = { leanPin: pin, mathlibRev, profile, imports, ...(projectFiles.length ? {projectFiles} : {}) }
  return { ...identity, environmentId: digest(canonical(identity)) }
}

function source(rev: Revision) {
  const {code} = rev
  return { code, codeSha256: digest(code), normalizedRev: digest(rev.text) }
}

async function reference(project: string, id: string, spec: Challenge, proof: Revision, inputs: Inputs) {
  const ref = revision(project, spec)
  const {targets} = spec
  const liveDigest = digest(JSON.stringify([id, ref.rev, targets]))
  const {environmentId} = await inputs(ref)
  const code = source(ref).code
  const data = { id, targets, challengeCodeSha256: digest(code) }
  // v1 has one import context. Do not publish private owner inputs, or
  // imply a standalone challenge can be read under a different prelude.
  const publish = spec.publish && ref.key === proof.key
  const portable: Reference = { ...data, digest: digest(canonical({ ...data, environmentId })),
    ...(publish ? {challengeCode:code} : {}) }
  return { portable, liveDigest }
}

function challengeIdentity(c: Reference | null) {
  if (!c) return null
  const {challengeCode, ...identity} = c
  return identity
}

function reported(e: Evidence | Bundle["evidence"]) {
  const { status, scope, exportHash, kernels, axioms, holes, visited, diagnostics, targets, roots, statements } = e
  return { status, scope, exportHash, kernels, axioms, holes, visited, diagnostics, targets, roots, statements }
}

function successful(e: Evidence) {
  if (!e.receipt || !e.exportHash) throw Error(`Bundle proof ${e.status}: ${e.diagnostics.join("\n")}`)
  return e.receipt
}

// No trust in the witness's source text or its printed statement. Check both
// exact kernel inputs, then compare the exported types and their definitions.
async function withWitness(project: string, rev: Revision, targets: string[], witness: Witness | undefined,
    proof: (path?: string) => Promise<Evidence>, signal: AbortSignal, permitted: readonly string[] = allowedAxioms) {
  if (!witness) return { evidence: await proof(), witnessExportHash: undefined }
  if (targets.length !== 1) throw Error("A witness requires exactly one target")
  const work = await mkdtemp(join(scratch(), "audit-witness-"))
  try {
    const evidence = await proof(join(work, "proof.ndjson"))
    successful(evidence)
    const {theoremName, witnessCode} = witness
    const w = revision(project, {profile:rev.profile, imports:rev.extraImports, code:witnessCode})
    same(w.env.id, rev.env.id, "witness environment")
    const checked = await new Verifier(project, {}).verify(w, {targets:[theoremName]}, signal, join(work, "witness.ndjson"))
    successful(checked)
    same(checked.policy, evidence.policy, "witness policy")
    if (checked.axioms.some(name => !permitted.includes(name))) throw Error("Witness exceeds bundle axiom policy")
    await writeFile(join(work, "witness.json"), JSON.stringify({target:targets[0], witness:theoremName}))
    await writeFile(join(work, "Witness.lean"), witnessHelper)
    const check = await run({id:rev.env.id, libs:[]}, ["lean","--run","Witness.lean"], signal, {work})
    if (check.code || check.stdout.trim() !== "ok") throw Error(`Witness mismatch: ${check.stderr}${check.stdout}`)
    return { evidence, witnessExportHash: checked.exportHash! }
  } finally { await rm(work, { recursive: true, force: true }) }
}

async function checkInputs(rev: Revision, b: Bundle, policy: string, inputs: Inputs) {
  same(source(rev), b.source, "source")
  same({ ...await inputs(rev), policyHash:policy }, b.toolchain, "toolchain")
}

// Recreate the checked subject bytes when attaching or linking an independently
// verified witness to a historical receipt. A matching statement alone is not enough.
async function attachWitness(project: string, record: RecordInput, witness: Witness, signal: AbortSignal,
    permitted?: readonly string[]) {
  const { source:rev, evidence:e } = record
  successful(e)
  const proof = (path?: string) => new Verifier(project, {}).verify(rev, {targets:e.targets}, signal, path)
  const checked = await withWitness(project, rev, e.targets, witness, proof, signal, permitted)
  same(checked.evidence.exportHash, e.exportHash, "witness subject")
  same(checked.evidence.policy, e.policy, "witness policy")
  return checked.witnessExportHash!
}

export async function exportBundle(project: string, challenges: Challenges, verifier: Verifier, record: RecordInput,
    options: ExportOptions, readability: Bundle["readability"], signal: AbortSignal): Promise<Bundle> {
  const {source:rev, evidence:e} = record
  const {inputs, check} = environments(project, signal)
  const toolchain = { ...await inputs(rev), policyHash:e.policy || null }
  const contract = async (r: RecordInput) => {
    if (!r.evidence.challenge) return null
    const ref = await reference(project, r.challenge!, challenges[r.challenge!], r.source, inputs)
    same(ref.liveDigest, r.evidence.challenge, "live challenge")
    return ref.portable
  }
  const challenge = await contract(record)
  let comparison = null
  if (e.comparison) {
    if (!options.original) throw Error("Pass the original bundle for a comparison")
    const original = replayableSchema.parse(options.original)
    const previous = verifier.record(e.comparison.receipt)
    await checkInputs(previous.source, original, previous.evidence.policy, inputs)
    same(reported(previous.evidence), reported(original.evidence), "original evidence")
    same(challengeIdentity(await contract(previous)), challengeIdentity(original.evidence.challenge), "original challenge")
    const old = previous.evidence.comparison
    const link = original.evidence.comparison
    same(old && [old.exportHash, old.order, old.reduced],
      link && [link.originalExportHash, link.order, link.reduced], "original comparison")
    const w = original.nonVacuityWitness
    if (w.status === "verified") {
      const hash = await attachWitness(project, previous, {theoremName:w.theoremName!, witnessCode:w.witnessCode!},
        signal, original.evidence.allowedAxioms)
      same(hash, w.witnessExportHash, "original witness export hash")
    }
    const { exportHash:originalExportHash, order, reduced } = e.comparison
    comparison = { originalExportHash, originalBundleSha256:original.bundleSha256, order, reduced }
  } else if (options.original) throw Error("Unexpected original bundle")
  let nonVacuityWitness: Bundle["nonVacuityWitness"] = {status:"unchecked"}
  if (options.witness === "not-applicable") nonVacuityWitness = {status:"not-applicable"}
  else if (options.witness) {
    const witnessExportHash = await attachWitness(project, record, options.witness, signal)
    nonVacuityWitness = {status:"verified", ...options.witness, witnessExportHash}
  }
  const content = {
    schema: "lean-bundle/v1" as const, createdAt: new Date().toISOString(), toolchain, source: source(rev),
    evidence: { ...reported(e), allowedAxioms:[...allowedAxioms], challenge, comparison },
    readability, nonVacuityWitness
  }
  const payload = { ...content, bundleId: digest(canonical([toolchain.environmentId, content.source, content.evidence])) }
  // Helpers are mounted read-only, but a host rebuild can replace them
  // between launches. Revalidate after the last witness/reference check.
  if (e.receipt) same(await policyHash(signal), e.policy, "policy")
  check()
  return bundleSchema.parse({ ...payload, bundleSha256:bundleHash(payload) })
}

// A replay has its own empty receipt table. Even comparison uses only an
// ephemeral receipt created by independently checking the supplied original.
export async function verifyBundle(project: string, challenges: Challenges, bundle: Bundle,
    original: Bundle | undefined, signal: AbortSignal) {
  const {bundle:b, original:base} = replaySchema.parse({bundle, original})
  const {inputs, check} = environments(project, signal)
  const { comparison } = b.evidence
  const policy = await policyHash(signal)
  async function replay(doc: Bundle, previous?: { checker: Verifier; receipt: string }) {
    const { evidence:e, toolchain:t, nonVacuityWitness:w } = doc
    const rev = revision(project, { profile:t.profile, imports:t.imports, code:doc.source.code })
    await checkInputs(rev, doc, policy, inputs)
    let checker = previous?.checker ?? new Verifier(project, challenges)
    let trust: "trusted" | "embedded" | null = null
    let liveDigest: string | null = null
    if (e.challenge) {
      const {id, targets, challengeCode} = e.challenge
      const owner = Object.hasOwn(challenges, id) ? challenges[id] : undefined
      if (!owner && !challengeCode) throw Error("Missing trusted challenge or published challenge code")
      // Only a configured owner can have private build diagnostics. The
      // fallback statement is already public, but still has no owner trust.
      const spec = owner ?? {profile:t.profile, imports:t.imports, code:challengeCode!, targets, publish:true}
      const ref = await reference(project, id, spec, rev, inputs)
      same(challengeIdentity(ref.portable), challengeIdentity(e.challenge), "challenge")
      liveDigest = ref.liveDigest
      trust = owner ? "trusted" : "embedded"
      if (!owner) checker = new Verifier(project, {[id]:spec})
    }
    const request = e.challenge ? {challenge:e.challenge.id} : previous ?
      {against:previous.receipt, order:e.comparison!.order ?? undefined} : {targets:e.targets}
    const proof = (path?: string) => checker.verify(rev, request, signal, path)
    const witness = w.status === "verified" ? {theoremName:w.theoremName!, witnessCode:w.witnessCode!} : undefined
    const { evidence, witnessExportHash } = await withWitness(project, rev, e.targets, witness, proof, signal, e.allowedAxioms)
    const receipt = successful(evidence)
    same(evidence.challenge, liveDigest, "replayed challenge environment")
    same(evidence.policy, t.policyHash, "policy")
    same(reported(evidence), reported(e), "replayed evidence")
    if (witness) same(witnessExportHash, w.witnessExportHash, "witness export hash")
    if (previous) {
      const {order, reduced, exportHash} = evidence.comparison!
      same([order,reduced,exportHash], [e.comparison!.order,e.comparison!.reduced,e.comparison!.originalExportHash], "comparison")
    }
    return { evidence, trust, checker, receipt }
  }
  const against = base && await replay(base)
  const { evidence, trust } = await replay(b, against)
  same(await policyHash(signal), policy, "policy")
  check()
  return {
    status: trust === "trusted" ? "verified" as const : "audited" as const,
    bundleSha256:b.bundleSha256, exportHash:evidence.exportHash!, targets:evidence.targets, kernels:evidence.kernels,
    axioms:evidence.axioms, visited:evidence.visited, challenge:trust, witness:b.nonVacuityWitness.status,
    comparison: comparison ? (against ? "matched" as const : "not-replayed" as const) : null
  }
}
