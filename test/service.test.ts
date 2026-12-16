import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { channel } from "node:diagnostics_channel"
import { EventEmitter } from "node:events"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { execFileSync } from "node:child_process"
import { scratch } from "../src/scratch.ts"
import { join } from "node:path"
import { LeanService } from "../src/service.ts"
import { digest, environment } from "../src/environment.ts"
import { bundleHash } from "../src/bundle-schema.ts"
import { compile, finished, run, snapshot, spawnLean } from "../src/sandbox.ts"
import { Transport } from "../src/transport.ts"

const clean = "theorem keep (n : Nat) : n = n := by\n  rfl"
const trusted = {
  fixed: { code: "theorem keep (n : Nat) : n = n := by sorry", targets: ["keep"] },
  context: { code: "def bound : Nat := 2\ntheorem claim : bound = bound := by sorry", targets:["claim"] }
}

test("single-document search uses the worker environment, not a workspace index", async t => {
  const child = spawnLean(environment(process.cwd(),"core"),
    ["lean","--server","--plugin=/helpers/Search.so"],{protocol:true})
  const exit = finished(child)
  const rpc = new Transport(child,()=>{})
  t.after(async()=>{rpc.dispose(); await exit})
  const uri = "file:///work/Scratch.lean"
  await rpc.request("initialize",{processId:null,rootUri:"file:///work",capabilities:{}})
  rpc.notify("initialized",{})
  // Wait for the watchdog's indexing task, not a guessed startup interval.
  await rpc.request("$/lean/waitForILeans",{})
  assert.deepEqual(await rpc.request("workspace/symbol",{query:"Nat.add_comm"}),[])
  const text = "import Lean\ntheorem localName : True := trivial"
  rpc.notify("textDocument/didOpen",{
    textDocument:{uri,version:1,languageId:"lean4",text},dependencyBuildMode:"never"
  })
  await rpc.request("textDocument/waitForDiagnostics",{uri,version:1})
  for (const query of ["Nat.add_comm","localName"]) {
    const result = await rpc.request<{hits:{name:string}[]}>("$/leanTools/search",
      {textDocument:{uri},query,mode:"exact",offset:0,count:1})
    assert.equal(result.hits[0]?.name,query)
  }
})

test("overlapping branches and delayed position queries use the original revision", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const [a,b] = await Promise.all([
    s.check({code:clean}), s.check({code:"theorem keep (n : Nat) : n = 3 := by\n  rfl"})
  ])
  assert.ok(a.ok && !b.ok)
  assert.equal(b.diagnostics[0].range.start.line, 1)
  const at = [{line:1,character:2}]
  const requests = [s.inspect({rev:a.rev,at}), s.inspect({rev:b.rev,at})]
  at[0].line = 10
  const [[first],[second]] = await Promise.all(requests)
  assert.equal(first.at.line,1)
  assert.ok(first.goals?.[0].includes("⊢ n = n"))
  assert.ok(second.goals?.[0].includes("⊢ n = 3"))
  assert.ok((await s.check({code:clean})).warm)
  const unicode = await s.check({code:"theorem ok : True := by\n  /- 📡 -/ trivial"})
  const [p] = await s.inspect({rev:unicode.rev,at:[{line:1,character:"  /- 📡 -/ ".length}]})
  assert.ok(p.goals?.[0].includes("True"))
  await assert.rejects(s.inspect({rev:unicode.rev,at:[{line:1,character:500}]}))
  const r = await s.search({rev:a.rev,query:"keep",by:"exact"})
  assert.equal(r.hits[0].module,"Scratch")
  const subset = await s.search({rev:a.rev,query:"Nat.add",count:2})
  assert.equal(subset.next,2)
  const next = await s.search({rev:a.rev,query:"Nat.add",cursor:2,count:2})
  assert.ok(next.hits.every(h => !subset.hits.some(prev=>prev.name===h.name)))
  const typed = await s.search({rev:a.rev,query:"Nat.add",by:"type"})
  assert.ok(typed.hits.some(h=>h.name==="Nat.add_eq"))
  const unfinished = await s.check({code:clean+"\n/- incomplete"})
  assert.equal(unfinished.ok,false)
  assert.equal((await s.search({rev:unfinished.rev,query:"keep",by:"exact"})).hits[0].module,"Scratch")
  const stopped = await s.check({code:clean+"\n#exit\ntheorem ignored : True := trivial"})
  assert.equal((await s.search({rev:stopped.rev,query:"ignored",by:"exact"})).total,0)
  assert.equal((await s.search({rev:stopped.rev,query:"keep",by:"exact"})).total,1)
})

test("sandbox hides host paths and prevents writes; abort reaps the worker and shutdown is final", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const denied = await s.check({code:`#eval IO.FS.readFile "${join(process.cwd(),"package.json")}"`})
  assert.equal(denied.ok,false)
  assert.ok(denied.diagnostics.some(d=>d.message.includes("package.json")))
  const write = await s.check({code:`#eval IO.FS.writeFile "/lean/forbidden" "test"`})
  assert.equal(write.ok,false)
  const controller = new AbortController()
  const task = s.check({code:`#eval IO.sleep 30000`},controller.signal)
  controller.abort()
  await assert.rejects(task,{name:"AbortError"})
  const again = await s.check({code:clean})
  assert.ok(again.ok && !again.warm)
  const pending = s.check({code:`#eval IO.sleep 30000`})
  const stopped = assert.rejects(pending)
  await s.close()
  await stopped
  await assert.rejects(s.check({code:clean}))
})

test("audit checks the whole submission and rejects admissions, forged targets and native axioms", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const hole = await s.verify({code:"theorem hole : False := by sorry"})
  assert.equal(hole.status,"rejected")
  assert.ok(hole.holes.includes("sorryAx"))
  const hidden = await s.verify({code:`set_option warn.sorry false\nprivate theorem hidden : False := by sorry\n${clean}`,targets:["keep"]})
  assert.equal(hidden.status,"rejected")
  assert.ok(hidden.axioms.includes("sorryAx"))
  for (const bad of [
    {code:`set_option warn.sorry false\nexample : True := by sorry\n${clean}`},
    {code:`set_option warn.sorry false\nexample : False := _root_.sorryAx False false\n${clean}`},
    {code:`set_option warn.sorry false\nexample : False := sorryAx False false\n${clean}`},
    {code:`set_option warn.sorry false\nexample : False := by\n  let «def» := 0\n  exact sorryAx False false\n${clean}`},
    {code:`axiom suspect : False\n${clean}`,targets:["keep"]},
    {code:"theorem native : 1+1=2 := by native_decide"},
    {code:clean,targets:["Nat.add_comm"]},
    {code:clean,targets:[]},
    {code:"theorem broken : False := by trivial"}
  ]) {
    const rejected = await s.verify(bad)
    assert.equal(rejected.status,"rejected",JSON.stringify(rejected))
    assert.equal(rejected.receipt,null)
  }
})

test("cancelling a running cold verifier cannot issue a receipt", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const controller = new AbortController()
  // Observe this process's actual compiler launch. Other test files audit
  // concurrently and may create or remove unrelated audit-* directories.
  const launches = channel("child_process")
  const observe = (event: unknown) => {
    const child = (event as {process: ChildProcessWithoutNullStreams}).process
    child.once("spawn", () => {
      if (child.spawnargs.includes("compile") && child.spawnargs.includes("Scratch.lean"))
        controller.abort()
    })
  }
  launches.subscribe(observe)
  t.after(() => { launches.unsubscribe(observe) })
  const verifying = s.verify({code:`#eval IO.sleep 30000\n${clean}`},controller.signal)
  await assert.rejects(verifying,{name:"AbortError"})
})

test("admissions are elaborated, not guessed from macro or local identifier spelling", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const macro = 'macro "placeholderT" : tactic => `(tactic| sorry)'
  const check = (body:string) => s.verify({code:`set_option warn.sorry false\n${body}\n${clean}`})
  const valid = await check(`${macro}\nexample (sorryAx : True) : True := sorryAx`)
  assert.equal(valid.status,"audited",JSON.stringify(valid))
  const unrelated = await check('run_cmd Lean.logError "Lean Tools: admitted transient proof: demonstration"')
  assert.equal(unrelated.status,"rejected")
  assert.deepEqual(unrelated.holes,[])
  for (const body of [
    `${macro}\nexample : False := by placeholderT`,
    'macro "gap" : command => `(example : False := by sorry)\ngap',
    'elab "holeT" : tactic => do Lean.Elab.admitGoal (← Lean.Elab.Tactic.getMainGoal) false\nexample : False := by holeT',
    '#guard_msgs(drop all) in\nexample : False := by sorry',
    'example : sorryAx Nat false = sorryAx Nat false := rfl'
  ]) {
    const v = await check(body)
    assert.equal(v.status,"rejected",JSON.stringify(v))
    assert.match(v.diagnostics.join(" "),/admitted transient proof/)
    assert.deepEqual(v.holes,["transient sorryAx"])
    assert.match(v.diagnostics.join(" "),/line \d+, column \d+/)
    assert.equal(v.receipt,null)
  }
})
test("actually reproduce lean4#15226 on imports and reject the hidden dependency", async t => {
  const project = await mkdtemp(join(scratch(),"cycle-"))
  t.after(()=>rm(project,{recursive:true,force:true}))
  const work = join(project,".lake/build/lib/lean")
  const s = new LeanService(project)
  t.after(()=>s.close())
  await mkdir(work,{recursive:true})
  // Adapted from leanprover/lean4#15226, comment 7596955105. Unlike
  // Classical.choice, this axiom is deliberately outside the allowlist.
  const code = "theorem Gap.bad : False := by sorry\ntheorem Gap.indirect : False := Gap.bad\n" +
    "theorem Gap.clean : True := trivial\n" +
    "axiom illicit : Nat\ntheorem usesChoice : ∃ n : Nat, n = n := ⟨illicit, rfl⟩\n" +
    Array.from({length:20},(_,i)=>`structure S${i} : Prop where\n  h : usesChoice = usesChoice`).join("\n")
  await writeFile(join(work,"Trap.lean"),code)
  const built = await compile(environment(project,"core"),work,"Trap.lean",join(work,"Trap.olean"),
    new AbortController().signal)
  assert.equal(built.code,0,built.stderr)
  assert.throws(()=>snapshot(environment(project,"project"),work,1),/capacity/)
  const check = await s.check({profile:"project",imports:["Trap"],code:
    "#print axioms S9\n#print axioms S9.mk\ntheorem useTrap (h : S9) : S9 := h"})
  assert.ok(check.ok)
  assert.ok(check.diagnostics.some(d=>d.message.includes("'S9' does not depend on any axioms")))
  assert.ok(check.diagnostics.some(d=>d.message.includes("illicit")))
  const audit = await s.verify({rev:check.rev})
  assert.equal(audit.status,"rejected")
  assert.deepEqual(audit.axioms,["illicit"])
  // Rehash the source and envelope of a clean bundle under the *same*
  // imported environment. Require the independent traversal to name the axiom.
  const bundle = await s.export_bundle({profile:"project",imports:["Trap"],code:"theorem useTrap : True := trivial"})
  assert.equal(bundle.evidence.status,"audited")
  const codeWithTrap = "theorem useTrap (h : S9) : S9 := h"
  bundle.source = {code:codeWithTrap, codeSha256:digest(codeWithTrap),
    normalizedRev:digest(`import Lean\nimport Trap\n${codeWithTrap}\n`)}
  bundle.bundleSha256 = bundleHash(bundle)
  await assert.rejects(s.verify_bundle({bundle}), /Disallowed dependencies: illicit/)
  // Only the example uses this import. The submitted theorem's graph is clean.
  const transient = (example:string) => s.verify({profile:"project",imports:["Trap"],code:`${example}\n${clean}`})
  const hidden = await transient("example : False := Gap.indirect")
  assert.equal(hidden.status,"rejected",JSON.stringify(hidden))
  assert.deepEqual(hidden.holes,["transient sorryAx"])
  assert.equal(hidden.receipt,null)
  const illicit = await transient("example : ∃ n : Nat, n = n := usesChoice")
  assert.equal(illicit.status,"rejected",JSON.stringify(illicit))
  assert.equal(illicit.receipt,null)
  assert.match(illicit.diagnostics.join(" "),/forbidden axiom illicit/)
  assert.equal((await transient("example : True := Gap.clean")).status,"audited")
  await writeFile(join(work,"Trap.olean"),"changed")
  await assert.rejects(s.verify({rev:check.rev}),/Stale/)
})

test("receipts bind statement, context and actual kernel verdict; no substitution or forgery", async t => {
  const s = new LeanService(process.cwd(),trusted)
  const other = new LeanService(process.cwd(),trusted)
  t.after(async()=>{await Promise.all([s.close(),other.close()])})
  const checked = await s.check({code:clean})
  const audit = await s.verify({code:`-- sorry\n/- nested /- admit -/ -/\n#eval IO.println "declaration uses \`sorry\`"\ntheorem localName (sorryAx : True) : True := sorryAx\n${clean}`})
  assert.equal(audit.status,"audited",JSON.stringify(audit))
  const proof = await s.verify({rev:checked.rev,challenge:"fixed"})
  assert.equal(proof.status,"verified",JSON.stringify(proof))
  assert.deepEqual(proof.kernels,["leanchecker","lean4lean"])
  assert.ok(proof.receipt && proof.challenge && proof.exportHash && proof.policy)
  const receipt = proof.receipt
  proof.targets.pop()
  const shown = await s.present({receipt,summary:"Not formal",latex:"n=n"})
  assert.deepEqual(shown.evidence.targets,["keep"])
  assert.ok(shown.lean.includes(clean))
  assert.equal(shown.evidence.scope,"exported-declarations")
  assert.equal(shown.evidence.statements[0].name,"keep")
  for (const key of [proof.rev,proof.environment,proof.policy,proof.exportHash,proof.challenge])
    assert.ok(shown.markdown.includes(key))
  assert.ok(shown.markdown.includes("Informal"))
  await assert.rejects(s.present({receipt:receipt+"0"}))
  await assert.rejects(other.present({receipt}))
  const changed = await s.verify({code:"theorem keep : True := trivial",challenge:"fixed"})
  assert.equal(changed.status,"rejected")
  assert.equal(changed.receipt,null)
  const shifted = await s.verify({code:"def bound : Nat := 1\ntheorem claim : bound = bound := rfl",challenge:"context"})
  assert.equal(shifted.status,"rejected",JSON.stringify(shifted))
  assert.ok(shifted.diagnostics.some(d=>d.includes("bound")))
  assert.equal((await s.verify({code:clean,challenge:"missing"})).status,"incomplete")
})

test("a worker launch without pipes and exhausted stream budgets fail locally", async t => {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams
  const transport = new Transport(child,()=>{})
  child.emit("error", Error("EMFILE"))
  await assert.rejects(transport.request("initialize",{}), /pipes/)
  const env = environment(process.cwd(),"core"), signal = new AbortController().signal
  const dir = await mkdtemp(join(scratch(),"stream-"))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  for(const output of [undefined,join(dir,"overflow")]){
    await assert.rejects(run(env, ["lean","--version"],signal,{output,budget:1}),/capacity/)
  }
  assert.equal((await run(env,["lean","--version"],signal)).code,0)
})

test("project profile refuses nonregular library entries", async t => {
  const project = await mkdtemp(join(scratch(),"ipc-"))
  t.after(()=>rm(project,{recursive:true,force:true}))
  const lib = join(project,".lake/build/lib/lean")
  await mkdir(lib,{recursive:true})
  // A FIFO is nonregular without imposing the Unix socket path length limit.
  execFileSync("mkfifo",[join(lib,"pipe")])
  assert.throws(()=>environment(project,"project"),/regular files/)
})
