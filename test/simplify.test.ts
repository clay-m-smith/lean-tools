import assert from "node:assert/strict"
import test from "node:test"
import { LeanService } from "../src/service.ts"
import { Transport } from "../src/transport.ts"

const noisy = `theorem total (x_1 y : Nat) (spare : y ≤ x_1) : y + x_1 = y + x_1 := by
  have «alias✝» := Eq.refl y
  have discarded := «alias✝»
  rewrite [Nat.add_comm]
  rfl`

test("a cleanup is a rechecked draft, not a receipt; the original and its unused condition survive", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const code = noisy.replace("theorem ", "theorem /- 📡 -/ ")
  const original = await s.check({code})
  assert.ok(original.ok,JSON.stringify(original.diagnostics))
  const review = await s.simplify({rev:original.rev,mode:"analyze"})
  assert.ok(review.ok && review.warm && !review.candidate)
  const unused = review.findings.find(f=>f.kind==="unusedHypothesis")
  assert.equal(unused?.range.start.character,code.indexOf("spare"))
  assert.ok(review.findings.some(f=>f.kind==="generatedName" && f.message.includes("x_1")))
  assert.ok(review.findings.some(f=>f.kind==="binderOrder"))
  const result = await s.simplify({rev:original.rev})
  assert.ok(result.candidate,JSON.stringify(result))
  const {rev,code:short,edits} = result.candidate
  assert.notEqual(rev,original.rev)
  assert.equal(short,code.slice(0,code.indexOf("by\n"))+"by rfl")
  assert.equal(edits.length,1)
  assert.deepEqual(edits[0].range.start,{line:0,character:code.indexOf("by\n")})
  assert.ok(result.findings.some(f=>f.kind==="deadHave"))
  assert.ok(!("receipt" in result.candidate) && !("receipt" in result))
  assert.equal((await s.check({code:short})).rev,rev)
  assert.equal((await s.simplify({rev})).candidate,null)
  const [old] = await s.inspect({rev:original.rev,at:[{line:1,character:2}]})
  assert.ok(old.goals?.some(g=>g.includes("spare")))
  const base = await s.verify({rev:original.rev})
  assert.ok(base.receipt)
  const compared = await s.verify({rev,against:base.receipt})
  assert.equal(compared.comparison?.receipt,base.receipt)
  assert.equal(compared.status,"audited")
  assert.deepEqual(compared.kernels,["leanchecker","lean4lean"])
})

test("scope-aware findings and parser spans respect comments, namespaces and implicit use", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const prefix = `namespace Other
theorem keep (p : Prop) (h : p) : p := by
  -- This note belongs to a person.
  skip
  assumption
end Other
`
  const code = prefix + `namespace Here
theorem keep (x : Nat) : x = x := by
  have x : True := trivial
  rfl
end Here`
  const r = await s.simplify({code})
  assert.ok(r.ok && r.candidate,JSON.stringify(r))
  assert.ok(r.candidate.code.startsWith(prefix))
  assert.ok(r.candidate.code.endsWith("by rfl\nend Here"))
  assert.ok(!r.findings.some(f=>f.target==="Other.keep" && f.kind==="unusedHypothesis"))
  assert.ok(r.findings.some(f=>f.target==="Here.keep" && f.kind==="shadow"))
  assert.equal((await s.simplify({rev:r.rev,target:"Other.keep"})).candidate,null)
  const missing = await s.simplify({rev:r.rev,target:"keep"})
  assert.ok(!missing.candidate && missing.blocked.length)
})

test("native transport, nested subproof, import and TryThis diagnostics stay actionable", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const code = `theorem move (p q : Prop) (e : p = q) (h : p) : q := by
  have kept : p := by
    skip
    skip
    skip
    exact h
  exact Eq.mp e kept
theorem squeeze (n : Nat) : 0 + n = n := by simp?
theorem suggest (n : Nat) : 0 + n = n := by exact?`
  const r = await s.simplify({code,imports:["Lean.Meta","Init"]})
  assert.ok(r.ok && r.candidate,JSON.stringify(r))
  assert.deepEqual(r.redundantImports,["Lean.Meta","Init"])
  assert.equal(r.candidate.code,code.replace("simp?", "simp"))
  assert.ok(r.findings.some(f=>f.kind==="opaqueExpression" && f.range.start.line===6))
  assert.ok(r.findings.some(f=>f.kind==="complexity" && f.range.start.line===1))
  assert.ok(r.findings.some(f=>f.kind==="suggestion" && f.message==="simp only [Nat.zero_add]"))
  // exact? can prefer the immediately preceding local theorem over Nat.zero_add.
  assert.ok(r.findings.some(f=>f.kind==="suggestion" && f.target==="suggest" && /^exact (squeeze|Nat\.zero_add) n$/.test(f.message)))
  assert.ok((await s.check({code:r.candidate.code})).ok)
})

test("batched pruning keeps a live intermediate and can discard a large dependent chain", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const dead = Array.from({length:100},(_,i)=>`  have noise${i} := ${i ? `noise${i-1}` : "h"}`).join("\n")
  const code = `theorem pair (p q : Prop) (h : p) (g : q) : q ∧ p := by
  have keep := And.intro g h
${dead}
  exact keep`
  const r = await s.simplify({code})
  assert.ok(r.ok && r.candidate,JSON.stringify(r))
  assert.equal(r.candidate.code,code.replace(dead+"\n",""))
  assert.equal(r.findings.filter(f=>f.kind==="deadHave").length,100)
  assert.equal((await s.simplify({rev:r.candidate.rev})).candidate,null)
  const live = `theorem aliases (p : Prop) (h : p) : p := by\n${dead}\n  exact noise99`
  const collapsed = await s.simplify({code:live})
  assert.equal(collapsed.candidate?.code,live.split("by\n")[0]+"by assumption")
  assert.ok(!collapsed.findings.some(f=>f.kind==="deadHave"))
  const batch = Array.from({length:100},(_,i)=>`theorem ok${i} : True := by\n  skip\n  trivial`).join("\n")
  const all = await s.simplify({code:batch})
  assert.equal(all.candidate?.code,batch.replaceAll("by\n  skip\n  trivial","by trivial"))
  assert.equal(all.candidate?.edits.length,100)
})

test("a rejected speculative tactic cannot leave files for the next warm branch", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const trial = `open Lean Elab Tactic
elab "markerTest" : tactic => withMainContext do
  if ((← getLCtx).findFromUserName? \`marker).isNone then
    IO.FS.writeFile "/tmp/rejected" "discarded"
    throwError "missing marker"
theorem trial : True := by
  have marker : True := trivial
  markerTest
  exact marker`
  const result = await s.simplify({code:trial})
  assert.ok(result.ok && result.candidate?.code.endsWith("by trivial"))
  const probe = await s.check({code:'#eval System.FilePath.pathExists "/tmp/rejected"'})
  assert.ok(probe.warm && probe.ok && probe.diagnostics.some(d=>d.message.trim()==="false"))
  for (const path of ["/work","/tmp","/dev/shm"]) {
    const write = await s.check({code:`#eval IO.FS.writeFile "${path}/marker" "discarded"`})
    assert.ok(!write.ok && write.diagnostics.some(d=>d.message.includes("read-only file system")))
  }
})

test("failed optional closers don't split into one recheck per declaration", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  // Observe actual document reloads, not wall time. Each `rfl` fails on p,
  // but must not suppress a valid closer elsewhere in the same document.
  const changes = t.mock.method(Transport.prototype,"notify").mock
  const code = Array.from({length:100},(_,i)=>
    `theorem ok${i} (p : Prop) (h : p) : p := by\n  skip\n  exact h`).join("\n")
  const clean = code.replaceAll("  skip\n","")
  const all = await s.simplify({code})
  assert.equal(all.candidate?.code,clean)
  assert.ok(changes.calls.filter(c=>c.arguments[0]==="textDocument/didChange").length <= 3)
  const extra = "\ntheorem reflEnd (n : Nat) : n = n := by exact Eq.refl n"
  const mixed = await s.simplify({code:code+extra})
  assert.equal(mixed.candidate?.code,clean+extra.replace("exact Eq.refl n","rfl"))
})

test("no proposal on failed, admitted or axiom-dependent input, even with hidden warnings", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const bad = await s.simplify({code:"theorem bad : False := by trivial"})
  assert.ok(!bad.ok && !bad.candidate && bad.diagnostics.some(d=>d.severity===1))
  for (const prelude of [
    `private theorem hole : False := by sorry`,
    `axiom illicit : True`,
    `macro "gap" : tactic => \`(tactic| sorry)\ntheorem hole : True := by gap`
  ]) {
    const r = await s.simplify({code:`set_option warn.sorry false\n${prelude}\n${noisy}`,target:"total"})
    assert.ok(r.ok && !r.candidate && r.blocked.length,JSON.stringify(r))
  }
})

test("concurrent cleanup of the same theorem name never crosses revisions or sessions", async t => {
  const a = new LeanService(process.cwd()), b = new LeanService(process.cwd())
  t.after(()=>Promise.all([a.close(),b.close()]).then(()=>{}))
  const inputs = [2,3,5,7].map(i=>`theorem branch (x : Nat) : x + ${i} = x + ${i} := by\n  skip\n  rfl`)
  const drafts = await Promise.all(inputs.map(code=>a.simplify({code})))
  for (const [i,r] of drafts.entries()) {
    assert.ok(r.candidate && r.candidate.code.startsWith(inputs[i].split(":= by")[0]))
    assert.ok(!r.candidate.code.includes("skip"))
    await assert.rejects(b.simplify({rev:r.candidate.rev}),/Unknown/)
    assert.equal((await a.check({code:r.candidate.code})).rev,r.candidate.rev)
  }
  const controller = new AbortController()
  const blocked = a.simplify({code:`#eval IO.sleep 30000\n${noisy}`},controller.signal)
  controller.abort()
  await assert.rejects(blocked,{name:"AbortError"})
  assert.ok((await a.simplify({rev:drafts[0].rev})).candidate)
})
