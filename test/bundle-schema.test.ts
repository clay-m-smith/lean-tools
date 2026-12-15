import assert from "node:assert/strict"
import { test } from "node:test"
import { z } from "zod"
import { allowedAxioms, bundleHash, bundleSchema, canonical, type Bundle } from "../src/bundle-schema.ts"
import { digest } from "../src/environment.ts"

const hash = "a".repeat(64)
const code = "theorem α : True := trivial\r\n"
const challenge = { id: "reference", digest: hash, targets: ["α"], challengeCodeSha256: digest(code) }
const comparison = { originalBundleSha256: hash, originalExportHash: hash, order: [0], reduced: [] }
type Input = Omit<Bundle, "bundleSha256">

function fixture(): Input {
  return {
    schema: "lean-bundle/v1", bundleId: "test", createdAt: "2026-12-13T09:00:00.000Z",
    toolchain: {
      leanPin: "leanprover/lean4:v4.36.0", mathlibRev: "none", profile: "core",
      imports: ["Lean", "Α.𐐀₂'._"], policyHash: hash, environmentId: hash
    },
    source: { code, codeSha256: digest(code), normalizedRev: hash },
    evidence: {
      status: "audited", scope: "exported-declarations", exportHash: hash, kernels: ["leanchecker", "lean4lean"],
      axioms: ["propext"], allowedAxioms: [...allowedAxioms], visited: 1, diagnostics: [], holes: [],
      targets: ["α"], roots: ["α"], statements: [{ name: "α", type: "True" }], challenge: null, comparison: null
    },
    readability: { analyzed: false, findings: [], blocked: [], redundantImports: [] },
    nonVacuityWitness: { status: "unchecked" }
  }
}

function signed(input: Input): Bundle {
  return { ...input, bundleSha256: bundleHash(input) }
}

// Recompute the outer digest so semantic failures cannot pass just by invalidating it.
function valid(input: Input) {
  return bundleSchema.safeParse(signed(input)).success
}

test("canonical UTF-8 JSON sorts keys recursively, preserving array order and exact code", () => {
  assert.equal(canonical({ z: [2, { y: "α🙂\r\n", a: false }], a: null }),
    '{"a":null,"z":[2,{"a":false,"y":"α🙂\\r\\n"}]}')
  const b = signed(fixture())
  assert.deepEqual(bundleSchema.parse(b), b)
  const { createdAt, bundleSha256, ...payload } = b
  assert.equal(bundleSha256, digest(canonical(payload)))
  b.createdAt = "2025-01-01T01:00:00+01:00"
  b.originSessionReceipt = "session"
  b.evidence.receipt = "receipt"
  assert.equal(bundleHash(b), bundleSha256)
  assert.deepEqual(bundleSchema.parse(b), b)
  b.notes = "hashed"
  assert.equal(bundleSchema.safeParse(b).success, false)
  b.source.code = code.replace("\r\n", "\n")
  assert.equal(valid(b), false)
})

test("closed schema exports to JSON Schema and validates witness and UTF-16 position syntax", () => {
  assert.equal(z.toJSONSchema(bundleSchema).additionalProperties, false)
  const b = fixture()
  const start = { line: 0, character: 2 }
  b.readability.findings.push({ target: "", kind: "", message: "", range: { start, end: { ...start } } })
  b.readability.simplifiedFromExportHash = null
  b.nonVacuityWitness = { status: "verified", theoremName: "α", witnessCode: code }
  assert.equal(valid(b), false)
  b.nonVacuityWitness.witnessExportHash = hash
  assert.equal(valid(b), true)
  for (const character of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    start.character = character
    assert.equal(valid(b), false)
  }
  start.character = Number.MAX_SAFE_INTEGER
  assert.equal(valid(b), true)
  Object.assign(start, { column: 2 })
  assert.equal(valid(b), false)
  assert.equal(valid(Object.assign(fixture(), { extra: true })), false)
  assert.equal(valid({ ...fixture(), createdAt: "2026-02-30T00:00:00Z" }), false)
  assert.equal(valid({ ...fixture(), createdAt: "0000-01-01T00:00:00Z" }), false)
})

test("Unicode scalar bounds, Lean module categories and safe unique relative project paths", () => {
  const b = fixture()
  b.bundleId = "🙂".repeat(120)
  b.notes = "🙂".repeat(500)
  const file = { path: "α/" + "🙂".repeat(510), sha256: hash }
  b.toolchain.projectFiles = [file]
  assert.equal(valid(b), true)
  assert.equal(valid({ ...b, notes: b.notes + "a" }), false)
  assert.equal(valid({ ...b, bundleId: "__proto__" }), false)
  assert.equal(valid({ ...b, originSessionReceipt: "\ud800" }), false)
  assert.equal(valid({ ...b, replayHint: "\udfff" }), false)
  for (const imports of [["Lean", "Lean"], ["Lean.₂"], ["A..B"], ["A.🙂"], ["A\u0301"], ["A\n"]])
    assert.equal(valid({ ...b, toolchain: { ...b.toolchain, imports } }), false)
  b.toolchain.projectFiles.push({ ...file, sha256: digest("other") })
  assert.equal(valid(b), false)
  for (const path of [file.path + "a", "/a", "a//b", "a/../b", "a/.", "a/", "a\\b", "a:b", "a\u0085b"]) {
    b.toolchain.projectFiles = [{ path, sha256: hash }]
    assert.equal(valid(b), false, path)
  }
})

test("early failures allow empty or repeated targets, null policy and partial evidence, not both references", () => {
  for (const status of ["incomplete", "rejected"] as const) {
    const b = fixture()
    b.toolchain.policyHash = null
    b.evidence = { ...b.evidence, status, exportHash: null, kernels: [], axioms: ["sorryAx"],
      holes: ["sorryAx"], visited: 0, statements: [], targets: [] }
    assert.equal(valid(b), true)
    b.evidence.targets = ["x", "x"]
    b.evidence.challenge = challenge
    assert.equal(valid(b), true)
    b.evidence.comparison = comparison
    assert.equal(valid(b), false)
    b.evidence.challenge = null
    assert.equal(valid(b), true)
    b.evidence.statements = [{ name: "x", type: "A" }, { name: "x", type: "B" }]
    assert.equal(valid(b), false)
  }
})

test("success requires policy, both kernels, allowed dependencies and covered distinct targets", () => {
  const b = fixture()
  b.evidence.comparison = comparison
  assert.equal(valid(b), true)
  assert.equal(valid({ ...b, toolchain: { ...b.toolchain, policyHash: null } }), false)
  const invalid: Partial<Bundle["evidence"]>[] = [
    { exportHash: null }, { kernels: ["leanchecker"] }, { kernels: ["lean4lean"] }, { visited: 0 },
    { allowedAxioms: [] }, { allowedAxioms: ["propext", "propext"] }, { axioms: ["sorryAx"] },
    { holes: ["sorryAx"] }, { targets: [] }, { targets: ["α", "α"] }, { targets: ["β"] }, { statements: [] },
    { challenge, comparison: null }, { comparison: { ...comparison, order: [-1] } }
  ]
  for (const change of invalid)
    assert.equal(valid({ ...b, evidence: { ...b.evidence, ...change } }), false, JSON.stringify(change))
})

test("verified requires matching challenge target set and validates supplied challenge code", () => {
  const b = fixture()
  b.evidence.status = "verified"
  assert.equal(valid(b), false)
  b.evidence.challenge = challenge
  assert.equal(valid(b), true)
  b.evidence.challenge = { ...challenge, challengeCode: code + " " }
  assert.equal(valid(b), false)
  b.evidence.challenge.challengeCode = code
  b.evidence.targets.push("β")
  b.evidence.statements.push({ name: "β", type: "True" })
  assert.equal(valid(b), false)
  b.evidence.challenge.targets = ["β", "α"]
  assert.equal(valid(b), true)
  b.evidence.comparison = comparison
  assert.equal(valid(b), false)
})
