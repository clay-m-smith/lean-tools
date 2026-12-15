import { Plugin, Tool } from "@opencode/plugin/effect"
import { Deferred, Effect, Stream } from "effect"
import { realpath } from "node:fs/promises"
import { z } from "zod"
import { LeanService } from "./service.ts"
import { text as str } from "./bundle-schema.ts"
import { challenge, specs } from "./tools.ts"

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
