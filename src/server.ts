import { Plugin, Tool } from "@opencode/plugin/effect"
import { Deferred, Effect, Stream } from "effect"
import { realpath } from "node:fs/promises"
import { z } from "zod"
import { LeanService } from "./service.ts"
import { edit, finding } from "./simplify.ts"
import { bundleSchema, moduleName, replayableSchema, replaySchema, text as str } from "./bundle-schema.ts"

const strings = str.array(), n = z.int().nonnegative()
const profile = z.enum(["core", "radar", "mathlib", "project"])
const source = { profile: profile.optional(), imports: moduleName.array().optional() }
const revision = { rev: str.min(1) }
const query = { query: str.trim().min(1), by: z.enum(["exact", "name", "type"]).optional(),
  count: z.int().positive().optional(), cursor: n.optional() }
const inline = { ...source, code: str }
// V2 2.5.1 decodes top-level unions by projecting onto the first matching
// shape, silently losing rev or challenge. Declare every key on one object.
// Repeat cross-field constraints at runtime before asking for permission.
const selection = { ...source, rev: revision.rev.optional() }
const standalone = (v: { rev?: string; profile?: string; imports?: string[] }) =>
  v.rev === undefined || (v.profile === undefined && v.imports === undefined)
const ownImports = { not: { anyOf: [{required:["rev","profile"]},{required:["rev","imports"]}] } }
const oneSource = { oneOf: [{required:["rev"]},{required:["code"]}] }
const exclusive = (v: {rev?: string; code?: string}) => (v.rev === undefined) !== (v.code === undefined)
const order = n.array()
const challenge = z.strictObject({ ...source, code: str, targets: strings.min(1), publish:z.boolean().optional() })
const position = z.strictObject({ line: n, character: n })
const point = z.object({ line: z.int(), character: n })
const diagnostic = z.object({ severity: n, message: str, range: z.object({ start: point, end: point }) })
const status = z.enum(["verified", "audited", "incomplete", "rejected"])
const evidence = z.object({
  status, scope: z.literal("exported-declarations"), rev: str, targets: strings, roots: strings, axioms: strings, diagnostics: strings,
  visited: n, holes: strings, kernels: strings, environment: str, policy: str, ms: n,
  exportHash: str.nullable(), challenge: str.nullable(), receipt: str.nullable(),
  comparison: z.object({ receipt: str, exportHash: str, order: order.nullable(), reduced: strings }).nullable(),
  statements: z.array(z.object({ name: str, type: str }))
})
const specs = {
  check: {
    description: "Elaborate inline Lean 4.36 (default core). Returns a session-local revision even on errors. ok is not verification.",
    input: z.strictObject(inline),
    output: z.object({ rev: str, ok: z.boolean(), warm: z.boolean(), ms: n,
      diagnostics: diagnostic.array(), declarations: strings })
  },
  inspect: {
    description: "Inspect zero-based UTF-16 positions in submitted code. null = unavailable, [] = no remaining goals.",
    input: z.strictObject({ ...revision, at: position.array() }),
    output: z.array(z.object({ at: position, goals: strings.nullable(), expected: str.nullable(), hover: str.nullable() }))
  },
  search: {
    description: "Find declarations in a revision or profile (default radar): name substring, exact name or space-separated constants occurring in the type.",
    input: z.strictObject({...selection,...query}).refine(standalone,"Revision already determines imports")
      .meta({allOf:[ownImports]}),
    output: z.object({ hits: z.array(z.object({ name: str, type: str, module: str, doc: str.nullable() })),
      next: n.nullable(), total: n })
  },
  simplify: {
    description: "Find readability issues on a rev or inline code. Default clean tries shorter proof bodies; analyze only reports findings. Candidate is an untrusted draft: verify it against an original receipt.",
    input: z.strictObject({...selection, code:str.optional(), target:str.min(1).optional(),
      mode:z.enum(["analyze","clean"]).optional()})
      .refine(standalone,"Revision already determines imports")
      .refine(exclusive,"Pass either rev or code").meta({allOf:[ownImports,oneSource]}),
    output: z.object({rev:str, ok:z.boolean(), diagnostics:diagnostic.array(), warm:z.boolean(), ms:n,
      findings:finding.array(), blocked:strings, redundantImports:strings,
      candidate:z.object({rev:str, code:str, edits:edit.array()}).nullable()})
  },
  verify: {
    description: "Audit rev OR code. Choose targets, trusted challenge ID, or against: original receipt (alpha-equivalence, leading lets/head beta in conclusions). For one original theorem, order lists all zero-based old binder indices in new order. Only a challenge can yield verified.",
    input: z.strictObject({...selection,code:str.optional(),targets:strings.optional(),challenge:str.min(1).optional(),
      against:str.min(1).optional(), order:order.optional()})
      .refine(standalone,"Revision already determines imports")
      .refine(exclusive,"Pass either rev or code")
      .refine(v=>[v.challenge,v.targets,v.against].filter(x=>x!==undefined).length<=1,"Choose targets, challenge or against")
      .refine(v=>v.order===undefined || v.against!==undefined,"A binder order requires an original receipt")
      .meta({allOf:[ownImports,oneSource,
        {not:{required:["targets","challenge"]}}, {not:{required:["targets","against"]}},
        {not:{required:["challenge","against"]}}, {if:{required:["order"]},then:{required:["against"]}}]}),
    output: evidence
  },
  present: {
    description: "Render an authentic session receipt and its exact Lean source; optional summary and LaTeX are informal only.",
    input: z.strictObject({ receipt: str, summary: str.optional(), latex: str.optional() }),
    output: z.object({ status, markdown: str, latex: str.nullable(), lean: str, evidence })
  },
  export_bundle: {
    description: "Return lean-bundle/v1 JSON, not a file. Pass a receipt (plus original bundle for comparisons) OR rev/code with optional targets or challenge. analyze includes readability. A witness must prove joint inhabitation of one target's binders.",
    input: z.strictObject({...selection, code:str.min(1).optional(), receipt:str.min(1).optional(),
      targets:str.min(1).array().optional(), challenge:str.min(1).optional(), original:replayableSchema.optional(),
      analyze:z.boolean().optional(), witness:z.union([z.literal("not-applicable"),
        z.strictObject({theoremName:str.min(1), witnessCode:str.min(1)})]).optional()})
      .refine(standalone,"Revision already determines imports")
      .refine(v=>[v.receipt,v.rev,v.code].filter(x=>x!==undefined).length===1,"Choose receipt, rev or code")
      .refine(v=>!v.receipt || ![v.profile,v.imports,v.challenge,v.targets].some(x=>x!==undefined),
        "Receipt already determines source and targets")
      .refine(v=>!v.original || !!v.receipt,"A comparison requires a receipt")
      .refine(v=>!v.challenge || !v.targets,"Choose targets or challenge")
      .refine(v=>{
        const targets = v.targets ?? v.original?.evidence.targets
        return typeof v.witness !== "object" || !targets || targets.length === 1
      },"A witness requires exactly one target")
      .meta({allOf:[ownImports,{oneOf:[...oneSource.oneOf,{required:["receipt"]}]}]}),
    output: bundleSchema
  },
  verify_bundle: {
    description: "Replay persisted JSON in fresh sandboxes; no session state or file access required. Throws on mismatch. Only owner challenges yield verified. Pass original to replay a comparison link; otherwise only the proof is audited.",
    input: replaySchema,
    output: z.object({status:z.enum(["verified","audited"]), bundleSha256:str, exportHash:str,
      targets:strings, kernels:strings, axioms:strings, visited:n,
      challenge:z.enum(["trusted","embedded"]).nullable(), comparison:z.enum(["matched","not-replayed"]).nullable(),
      witness:z.enum(["verified","unchecked","not-applicable"])})
  }
}

const toolError = (error: unknown) => new Tool.Error({
  message: error instanceof Error ? error.message : String(error), error
})

export default Plugin.define({
  id: "lean-tools",
  effect: ctx => Effect.gen(function* () {
    type Session = { stop: Deferred.Deferred<void>; service?: LeanService; directory?: string }
    const sessions = new Map<string, Session>()
    const challenges = z.record(str, challenge).parse(ctx.options.challenges ?? {})
    let closed = false
    const retiring = new Set<Promise<void>>()
    function retire(sessionID: string) {
      const scope = sessions.get(sessionID)
      if (!scope) return
      sessions.delete(sessionID)
      Deferred.doneUnsafe(scope.stop, Effect.void)
      if (scope.service) {
        const task = scope.service.close()
        retiring.add(task)
        void task.then(() => retiring.delete(task), () => retiring.delete(task))
      }
    }
    const close = Effect.promise(async () => {
      closed = true
      for (const id of sessions.keys()) retire(id)
      await Promise.allSettled([...retiring])
    })
    yield* Effect.addFinalizer(() => close)
    yield* ctx.event.subscribe({
      types:["session.deleted","session.archived","session.moved","location.shutdown"]
    }).pipe(
      Stream.runForEach(e => e.type === "location.shutdown"
        ? (e.location?.directory === ctx.location.directory ? close : Effect.void)
        : Effect.sync(() => retire(e.data.sessionID))),
      Effect.ensuring(close),
      Effect.forkScoped
    )
    const tools = Object.entries(specs).map(([name, spec]): Tool.Info => ({
      name, description: spec.description,
      input: z.toJSONSchema(spec.input), output: z.toJSONSchema(spec.output),
      options: { namespace: "lean", codemode: true, permission: `lean_${name}` },
      execute: (data, context) => Effect.suspend(() => {
        const { sessionID, agent, messageID, id } = context
        if (closed) return Effect.fail(new Tool.Error({message:"Lean plugin unloaded"}))
        const input = spec.input.safeParse(data)
        if (!input.success) return Effect.fail(toolError(input.error))
        const scope: Session = sessions.get(sessionID) ?? {stop:Deferred.makeUnsafe<void>()}
        sessions.set(sessionID,scope)
        const directory = Effect.gen(function* () {
          const session = yield* ctx.session.get({ sessionID }).pipe(Effect.mapError(toolError))
          if (session.time.archived != null || closed || sessions.get(sessionID) !== scope)
            return yield* Effect.fail(new Tool.Error({message:"Lean session closed"}))
          return yield* Effect.tryPromise({try: () => realpath(session.location.directory), catch: toolError})
        })
        // Keep assert in the executor fiber: interrupting a pending assertion
        // withdraws only that prompt. A permission.reply("reject") would also
        // reject unrelated approvals in the same session.
        const run = Effect.gen(function* () {
          const project = yield* directory
          if (project.includes("\\"))
            return yield* Effect.fail(new Tool.Error({message:"Backslash in POSIX path is ambiguous for OpenCode permission matching"}))
          yield* ctx.permission.assert({
            sessionID, agent, source: { type: "tool", messageID, id },
            action: `lean_${name}`, resources: [project],
            // OpenCode stores patterns, not literal path strings.
            save: /[*?[\]{}\\]/.test(project) ? [] : [project]
          })
          const current = yield* directory
          return yield* Effect.tryPromise({
            try: async signal => {
              signal.throwIfAborted()
              if (closed || sessions.get(sessionID) !== scope || current !== project ||
                  (scope.directory && scope.directory !== project))
                throw Error("Session project changed during permission approval")
              scope.directory = project
              const service = scope.service ??= new LeanService(project, challenges)
              const result = await service[name as keyof typeof specs](input.data as never, signal)
              const output = spec.output.parse(result)
              return { output, content: JSON.stringify(output) }
            },
            catch: toolError
          })
        })
        const stop = Effect.fail(new Tool.Error({message:"Lean call cancelled"}))
        return Effect.raceAllFirst([run, Effect.andThen(Deferred.await(scope.stop), stop),
          ...(context.cancel ? [Effect.andThen(context.cancel, stop)] : [])])
      })
    }))
    yield* ctx.tool.transform(editor => {
      editor.namespace({ name: "lean", description: "Sandboxed Lean 4.36. check → inspect/search/simplify → verify → present. Revisions and receipts are session-local. export_bundle → verify_bundle for portable JSON." })
      for (const tool of tools) {
        if (editor.get(`lean_${tool.name}`)) throw Error(`Duplicate lean_${tool.name} registration`)
        editor.add(tool)
      }
    })
  })
})
