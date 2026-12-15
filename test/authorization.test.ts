import assert from "node:assert/strict"
import test from "node:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { scratch } from "../src/scratch.ts"
import { join } from "node:path"
import type { Plugin, Tool } from "@opencode/plugin/effect"
import { Effect, Exit, Scope, Stream } from "effect"
import plugin from "../src/server.ts"

// A retained native executor can outlive its registration. Exercise those
// interleavings at the permission boundary with no live permission prompts.
test("a stopped, moved or unloaded call cannot start work on another project", async t => {
  let directory = process.cwd()
  let requests = 0
  let check!: Tool.Info
  const tools = new Map<string,Tool.Info>()
  const scope = Scope.makeUnsafe()
  const unload = () => Effect.runPromise(Scope.close(scope,Exit.void))
  t.after(unload)
  let hold = false
  const pending = new Set<string>()
  let notify!: () => void
  const both = new Promise<void>(resolve=>{notify=resolve})
  const ctx = {
    options: {},
    event: {subscribe: () => Stream.never},
    session: { get: () => Effect.succeed({ time:{}, location: { directory } }) },
    tool: { transform: (fn: (editor: unknown) => void) => Effect.sync(()=>fn({
      namespace() {}, get() {}, add(tool: Tool.Info) { tools.set(tool.name,tool); if (tool.name === "check") check = tool }
    })) },
    permission: { assert: ({ resources, save, source }: { resources: string[]; save: string[]; source:{id:string} }) => Effect.suspend(()=>{
      assert.deepEqual(resources, [directory])
      assert.deepEqual(save, directory.endsWith("/**") ? [] : [directory])
      requests++
      if (hold) {
        pending.add(source.id)
        if (pending.size===2) notify()
        return Effect.ensuring(Effect.never,Effect.sync(()=>pending.delete(source.id)))
      }
      directory = process.cwd() + "/test"
      return Effect.void
    })}
  }
  await Effect.runPromise(Scope.provide(scope)(plugin.effect(ctx as unknown as Plugin.Context)))
  const call = (signal: AbortSignal,id="first") => Effect.runPromise(
    check.execute({code: "example : True := trivial"}, {sessionID:"test",id} as Tool.Context),{signal})
  await assert.rejects(call(AbortSignal.abort()))
  for (const [tool,input] of [
    ["verify",{}],["verify",{rev:"r",code:""}],["verify",{rev:"r",profile:"project"}],
    ["verify",{rev:"r",targets:["x"],challenge:"c"}],
    ["verify",{rev:"r",against:"original",targets:["x"]}],
    ["verify",{rev:"r",against:"original",challenge:"c"}],["verify",{rev:"r",order:[0]}],
    ["simplify",{}],["simplify",{rev:""}],["simplify",{rev:"r",code:"example : True := trivial"}],
    ["simplify",{rev:"r",profile:"core"}],["simplify",{rev:"r",imports:["Init"]}],
    ["search",{rev:"",query:"Nat"}],
    ["export_bundle",{}],["export_bundle",{receipt:""}],
    ["export_bundle",{code:"-- \ud800"}],["export_bundle",{code:"x",imports:["Bad..Module"]}],
    ["export_bundle",{code:"x",witness:{theoremName:"w",witnessCode:"\udfff"}}],
    ["verify_bundle",{}],["verify_bundle",{bundle:null}]
  ] as const) {
    await assert.rejects(Effect.runPromise(tools.get(tool)!.execute(input,{} as Tool.Context)))
  }
  assert.equal(requests, 0)
  await assert.rejects(call(new AbortController().signal), /project changed/)
  assert.equal(requests, 1)
  const root = await mkdtemp(join(scratch(), "permissions-"))
  t.after(() => rm(root, {recursive:true,force:true}))
  directory = join(root,"a\\b")
  await mkdir(directory)
  await assert.rejects(call(new AbortController().signal), /ambiguous/)
  assert.equal(requests,1)
  directory = join(root,"**")
  await mkdir(directory)
  await assert.rejects(call(new AbortController().signal), /project changed/)
  assert.equal(requests, 2)
  hold = true
  const stop = new AbortController()
  const first = assert.rejects(call(stop.signal))
  const other = assert.rejects(call(new AbortController().signal,"second"))
  await both
  stop.abort()
  await first
  assert.deepEqual([...pending],["second"])
  await unload()
  await other
  assert.equal(pending.size,0)
  await assert.rejects(call(new AbortController().signal), /unloaded/)
  assert.equal(requests, 4)
})
