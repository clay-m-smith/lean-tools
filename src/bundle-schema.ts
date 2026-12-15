import { z } from "zod"
import { digest } from "./environment.ts"

export const allowedAxioms = ["propext", "Classical.choice", "Quot.sound"] as const

// The contract uses Unicode scalar strings and code-point lengths, not JS .length.
export const text = z.string().refine(value => value.isWellFormed(), "Unpaired surrogate")
const name = text.min(1)
function bounded(schema: z.ZodString, maxLength: number) {
  return schema.refine(s => s.length <= maxLength || (s.length <= 2 * maxLength && [...s].length <= maxLength),
    `Expected at most ${maxLength} code points`).meta({ maxLength })
}
const identifier = bounded(name.refine(s => s !== "__proto__", "Reserved identifier"), 120)
const notes = bounded(text, 500)
const path = bounded(name.regex(/^(?!\.\.?(?:\/|$))[^/\\:\u0000-\u001f\u007f-\u009f]+(?:\/(?!\.\.?(?:\/|$))[^/\\:\u0000-\u001f\u007f-\u009f]+)*$/u), 512)
export const moduleName = name.regex(/^[^.\s\ufeff]+(?:\.[^.\s\ufeff]+)*$/).refine(
  m => /^[\p{L}_][\p{L}\p{N}_']*(?:\.[\p{L}_][\p{L}\p{N}_']*)*$/u.test(m), "Invalid Lean module name")
const date = z.iso.date()
const createdAt = z.string()
  .regex(/^\d{4}-\d\d-\d\d[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/)
  .refine(value => !value.startsWith("0000") && date.safeParse(value.slice(0, 10)).success,
    "Invalid calendar date").meta({ format: "date-time" })
const sha256 = z.string().regex(/^[a-f0-9]{64}$/).max(64)
const safeUint = z.int().min(0).max(Number.MAX_SAFE_INTEGER)
const position = z.strictObject({ line: safeUint, character: safeUint })
const unique = (values: string[]) => new Set(values).size === values.length
const names = z.array(name).refine(unique, "Duplicate name").meta({ uniqueItems: true })
const strings = z.array(text)

const toolchain = z.strictObject({
  leanPin: name,
  mathlibRev: z.string().regex(/^(?:[a-f0-9]{40}|none)$/),
  profile: z.enum(["core", "project", "radar", "mathlib"]),
  imports: z.array(moduleName).refine(unique, "Duplicate module").meta({ uniqueItems: true }),
  policyHash: sha256.nullable(),
  environmentId: sha256,
  projectFiles: z.array(z.strictObject({ path, sha256 }))
    .refine(files => unique(files.map(file => file.path)), "Duplicate project file path").optional()
})

const source = z.strictObject({ code: name, codeSha256: sha256, normalizedRev: sha256 })
  .refine(s => digest(s.code) === s.codeSha256, { path: ["codeSha256"], message: "codeSha256 mismatch" })

const challenge = z.strictObject({
  id: identifier, digest: sha256, targets: names.min(1),
  challengeCodeSha256: sha256, challengeCode: name.optional()
}).refine(c => c.challengeCode === undefined || digest(c.challengeCode) === c.challengeCodeSha256,
  { path: ["challengeCodeSha256"], message: "challengeCodeSha256 mismatch" })

const comparison = z.strictObject({
  originalExportHash: sha256, originalBundleSha256: sha256,
  order: z.array(safeUint).nullable(), reduced: strings
})

const evidence = z.strictObject({
  status: z.enum(["verified", "audited", "incomplete", "rejected"]),
  scope: z.literal("exported-declarations"),
  exportHash: sha256.nullable(), kernels: names, axioms: names,
  allowedAxioms: z.array(z.enum(allowedAxioms)).refine(unique, "Duplicate allowed axiom").meta({ uniqueItems: true }),
  holes: strings, visited: safeUint, diagnostics: strings,
  targets: z.array(name), roots: names,
  statements: z.array(z.strictObject({ name, type: name }))
    .refine(items => unique(items.map(item => item.name)), "Duplicate statement name"),
  receipt: text.nullable().optional(),
  challenge: challenge.nullable(), comparison: comparison.nullable()
}).refine(e => e.challenge === null || e.comparison === null, "Challenge and comparison are mutually exclusive")

const readability = z.strictObject({
  analyzed: z.boolean(),
  findings: z.array(z.strictObject({
    target: text, kind: text, message: text,
    range: z.strictObject({ start: position, end: position })
  })),
  blocked: strings, redundantImports: strings,
  simplifiedFromExportHash: sha256.nullable().optional()
})

const nonVacuityWitness = z.strictObject({
  status: z.enum(["verified", "not-applicable", "unchecked"]),
  theoremName: name.optional(), witnessCode: name.optional(), witnessExportHash: sha256.optional(),
  notes: notes.optional()
}).refine(w => w.status !== "verified" || !!(w.theoremName && w.witnessCode && w.witnessExportHash),
  "Verified witness requires theoremName, witnessCode and witnessExportHash")

export const bundleSchema = z.strictObject({
  schema: z.literal("lean-bundle/v1"), bundleId: identifier, createdAt,
  toolchain, source, evidence, readability, nonVacuityWitness,
  bundleSha256: sha256, originSessionReceipt: text.nullable().optional(),
  replayHint: notes.optional(), notes: notes.optional()
}).superRefine((bundle, ctx): void => {
  if (bundleHash(bundle) !== bundle.bundleSha256)
    ctx.addIssue({ code: "custom", path: ["bundleSha256"], message: "bundleSha256 mismatch" })

  const e = bundle.evidence
  // An early failure may report the very targets or dependencies that caused it.
  if (e.status !== "verified" && e.status !== "audited") return
  if (bundle.toolchain.policyHash === null)
    ctx.addIssue({ code: "custom", path: ["toolchain", "policyHash"], message: "Successful audit requires policyHash" })
  const issue = (field: keyof typeof e, message: string) =>
    ctx.addIssue({ code: "custom", path: ["evidence", field], message })
  if (e.exportHash === null) issue("exportHash", "Missing checked export hash")
  if (!e.kernels.includes("leanchecker") || !e.kernels.includes("lean4lean")) issue("kernels", "Both kernels required")
  const allowed = new Set<string>(e.allowedAxioms)
  if (e.axioms.some(a => !allowed.has(a))) issue("axioms", "Disallowed axiom")
  if (e.holes.length) issue("holes", "Successful audit cannot report holes")
  if (!e.visited) issue("visited", "Successful audit must visit declarations")
  const statements = new Set(e.statements.map(s => s.name))
  const targets = new Set(e.targets)
  if (!targets.size || targets.size !== e.targets.length || e.targets.some(t => !statements.has(t)))
    issue("targets", "Require distinct nonempty targets covered by statements")
  if (e.status === "verified") {
    if (!e.challenge || e.challenge.targets.length !== targets.size || e.challenge.targets.some(t => !targets.has(t)))
      issue("challenge", "Verified challenge targets must match evidence targets")
  } else if (e.challenge !== null) issue("challenge", "Audited evidence cannot contain a challenge")
})

export type Bundle = z.infer<typeof bundleSchema>

// Failed documents can be saved, but cannot serve as proof inputs. Apply
// these checks to both tools before approval, including a linked original.
export const replayableSchema = bundleSchema
  .refine(b => ["audited","verified"].includes(b.evidence.status), "Bundle does not report a successful proof")
  .refine(b => b.nonVacuityWitness.status !== "verified" || b.evidence.targets.length === 1,
    "A witness requires exactly one target")
  // v1 validates a set. Replay reproduces the owner's ordered target list.
  .refine(({evidence:e}) => !e.challenge || canonical(e.challenge.targets) === canonical(e.targets),
    "Challenge targets mismatch")

export const replaySchema = z.strictObject({bundle:replayableSchema, original:replayableSchema.optional()})
  .superRefine(({bundle, original}, ctx) => {
    if (!original) return
    const issue = (message:string) => ctx.addIssue({code:"custom", message})
    const link = bundle.evidence.comparison
    if (!link) issue("Unexpected original bundle")
    else if (link.originalBundleSha256 !== original.bundleSha256 ||
        link.originalExportHash !== original.evidence.exportHash) issue("Original bundle or export hash mismatch")
    else if (canonical(bundle.evidence.targets) !== canonical(original.evidence.targets))
      issue("Original targets mismatch")
    else if (link.order !== null) {
      // Binder count and dependent domains are checked against the exports.
      const order = link.order
      if (original.evidence.targets.length !== 1 || new Set(order).size !== order.length ||
          order.some(i => i >= order.length)) issue("Expected a binder permutation for one target")
    }
  })

// rf_kit uses compact, key-sorted UTF-8 JSON. Bundle keys are ASCII and all
// numbers are safe integers. Preserve array order and the exact string contents.
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter(k => record[k] !== undefined).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonical(record[k])}`).join(",")}}`
}

export function bundleHash(input: Omit<Bundle, "bundleSha256">): string {
  const { createdAt, originSessionReceipt, bundleSha256, evidence, ...content } = input as Bundle
  const { receipt, ...reported } = evidence
  return digest(canonical({ ...content, evidence: reported }))
}
