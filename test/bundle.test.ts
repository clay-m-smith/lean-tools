import assert from "node:assert/strict"
import type { ChildProcess } from "node:child_process"
import { channel } from "node:diagnostics_channel"
import syncFs, { writeFileSync } from "node:fs"
import fs, { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { scratch } from "../src/scratch.ts"
import { join } from "node:path"
import test from "node:test"
import { bundleHash, canonical, type Bundle } from "../src/bundle-schema.ts"
import { digest, environment } from "../src/environment.ts"
import { compile } from "../src/sandbox.ts"
import { LeanService } from "../src/service.ts"
import { hashFile } from "../src/verify.ts"

const code = "theorem identityN (n : Nat) : n = n := by rfl"
const challenge = {targets:["identityN"], code:code.replace("rfl","sorry"), publish:true}
const owners = {identity:challenge}
const zero = "0".repeat(64)

function change(bundle: Bundle, mutate: (b: Bundle)=>void) {
  const b = structuredClone(bundle)
  mutate(b)
  b.bundleSha256 = bundleHash(b)
  return b
}

test("file hashing handles short reads, same-size changes and cancellation without sharing state", async t => {
  const dir = await mkdtemp(join(scratch(),"hash-"))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path = join(dir,"bytes")
  const signal = new AbortController().signal
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 13, 0xa5)
  bytes.fill(0x5a, 1024 * 1024)
  for (const length of [0, 3, 1024 * 1024, bytes.length]) {
    const data = bytes.subarray(0,length)
    await writeFile(path,data)
    assert.equal(await hashFile(path,signal),digest(data))
  }
  bytes[0] ^= 1
  await writeFile(path,bytes)
  assert.equal(await hashFile(path,signal),digest(bytes))

  // Force a partial first read. Abort while a real read is outstanding
  // and require closure before the rejection reaches the caller.
  const controller = new AbortController()
  const handle = await fs.open(path,"r")
  const read = handle.read.bind(handle)
  const reads = t.mock.method(handle,"read",(buffer:Buffer) => {
    const pending = read(buffer,0,31,null)
    controller.abort()
    return pending
  })
  const mock = t.mock.method(fs,"open",async()=>handle)
  syncBuiltinESMExports()
  try {
    await assert.rejects(hashFile(path,controller.signal),{name:"AbortError"})
    assert.equal(reads.mock.callCount(),1)
    assert.equal(handle.fd,-1)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    await handle.close()
  }
  await assert.rejects(hashFile(join(dir,"absent"),AbortSignal.abort()),{name:"AbortError"})
})

test("receipt-free replay binds portable inputs, not a self-asserted status or session", async t => {
  const issuer = new LeanService(process.cwd(), owners)
  const replay = new LeanService(process.cwd(), owners)
  const reader = new LeanService(process.cwd())
  t.after(async()=>{ await Promise.all([issuer.close(),replay.close(),reader.close()]) })
  const issued = await issuer.verify({code,challenge:"identity"})
  assert.ok(issued.receipt)
  const bundle = await issuer.export_bundle({receipt:issued.receipt})
  assert.equal(bundle.source.code,code)
  assert.equal(bundle.evidence.exportHash,issued.exportHash)
  assert.equal(bundle.evidence.challenge?.challengeCode,challenge.code)
  assert.equal(bundle.nonVacuityWitness.status,"unchecked")
  assert.equal(bundle.toolchain.mathlibRev,"none")
  assert.ok(!JSON.stringify(bundle).includes(process.cwd()))
  const inline = await issuer.export_bundle({code,challenge:"identity"})
  assert.equal(inline.bundleSha256,bundle.bundleSha256)
  await issuer.close()
  await assert.rejects(replay.export_bundle({receipt:issued.receipt}), /receipt/)
  const saved: Bundle = JSON.parse(JSON.stringify(bundle))
  saved.originSessionReceipt = "bogus"
  saved.evidence.receipt = issued.receipt
  saved.createdAt = "2024-01-01T00:00:00Z"
  const result = await replay.verify_bundle({bundle:saved})
  assert.equal(result.status,"verified")
  assert.equal(result.challenge,"trusted")
  assert.deepEqual(result.kernels,["leanchecker","lean4lean"])
  assert.equal(result.exportHash,issued.exportHash)
  await assert.rejects(replay.present({receipt:issued.receipt}), /receipt/)
  const unowned = await reader.verify_bundle({bundle:saved})
  assert.equal(unowned.status,"audited")
  assert.equal(unowned.challenge,"embedded")
  const privateRef = change(saved,b=>{delete b.evidence.challenge!.challengeCode})
  await assert.rejects(reader.verify_bundle({bundle:privateRef}), /challenge/)
  assert.equal((await replay.verify_bundle({bundle:privateRef})).status,"verified")
  await assert.rejects(replay.verify_bundle({bundle:{...saved,bundleSha256:zero}}),/bundleSha256/)

  // Recompute the envelope in each attack: an outer digest is not a signature.
  for (const mutate of [
    b=>{b.source.code+=" "},
    b=>{b.source.normalizedRev=zero},
    b=>{b.evidence.exportHash=zero},
    b=>{b.evidence.challenge!.digest=zero},
    b=>{b.evidence.challenge!.challengeCode+=" "},
    b=>{b.evidence.axioms.push("Classical.choice")},
    b=>{b.evidence.roots=[]},
    b=>{b.evidence.visited++},
    b=>{b.evidence.statements[0].type="False"},
    b=>{b.toolchain.policyHash=zero},
    b=>{b.toolchain.environmentId=zero},
    b=>{b.toolchain.leanPin="leanprover/lean4:v4.30.0"},
    b=>{b.evidence.diagnostics.push("unreported")}
  ] as ((b:Bundle)=>void)[])
    await assert.rejects(replay.verify_bundle({bundle:change(saved,mutate)}), /mismatch/)

  const different = new LeanService(process.cwd(), {identity:{...challenge,code:"theorem identityN : True := by sorry"}})
  t.after(()=>different.close())
  // Even an internally consistent alternative contract cannot replace the owner's.
  const substituted = await different.export_bundle({code:"theorem identityN : True := trivial",challenge:"identity"})
  await assert.rejects(replay.verify_bundle({bundle:substituted}),/challenge mismatch/)
  const forged = change(saved,b=>{
    b.source.code = "example : False := by sorry\n"+code
    b.source.codeSha256 = digest(b.source.code)
    b.source.normalizedRev = digest(`import Lean\n${b.source.code}\n`)
  })
  await assert.rejects(replay.verify_bundle({bundle:forged}),/proof rejected/)
})

test("early failures are exportable without proof authority", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  for (const targets of [[],["identityN","identityN"]]) {
    const bundle = await s.export_bundle({code,targets})
    assert.equal(bundle.evidence.status,"rejected")
    assert.deepEqual(bundle.evidence.targets,targets)
    await assert.rejects(s.verify_bundle({bundle}), /successful proof/)
  }
  const failed = await s.export_bundle({code,challenge:"unknown"})
  assert.equal(failed.evidence.status,"incomplete")
  assert.deepEqual(failed.evidence.targets,[])
  await assert.rejects(s.verify_bundle({bundle:failed}))
  const broken = await s.export_bundle({code:"theorem nope : False := trivial",analyze:true})
  assert.equal(broken.readability.analyzed,false)
  assert.ok(broken.readability.blocked.length)
})

test("private challenge build errors are redacted from native verification and export", async t => {
  const marker = "privateOwnerIdentifier935"
  const brokenContract = code.replace("rfl",`exact ${marker}`)
  const privateOwner = new LeanService(process.cwd(), {identity:{...challenge, publish:false,
    code:brokenContract}})
  t.after(()=>privateOwner.close())
  const request = {code,challenge:"identity"}
  const live = await privateOwner.verify(request)
  const saved = await privateOwner.export_bundle(request)
  for (const result of [live,saved]) {
    const e = "evidence" in result ? result.evidence : result
    assert.equal(e.status,"incomplete")
    assert.match(e.diagnostics.join(" "),/Private owner challenge failed to build/)
    assert.ok(!JSON.stringify(result).includes(marker))
  }

  // A malformed public statement in a self-consistently rehashed document
  // has no private owner. Replay should return the actual build error.
  const issuer = new LeanService(process.cwd(), owners)
  const reader = new LeanService(process.cwd())
  t.after(()=>Promise.all([issuer.close(),reader.close()]))
  const embedded = change(await issuer.export_bundle(request), b => {
    const c = b.evidence.challenge!
    c.challengeCode = brokenContract
    c.challengeCodeSha256 = digest(c.challengeCode)
    const {id, targets, challengeCodeSha256} = c
    c.digest = digest(canonical({id,targets,challengeCodeSha256,environmentId:b.toolchain.environmentId}))
  })
  await assert.rejects(reader.verify_bundle({bundle:embedded}), new RegExp(marker))
})

test("source bytes survive normalization, live handle reuse and replay", async t => {
  const raw = "-- exact \ufffd\r\r\n"+code+"\r\n"
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const proof = await s.verify({code:raw})
  assert.ok(proof.receipt)
  const other = await s.verify({code:raw.replace(/\r\n$/,"\n")})
  assert.ok(other.receipt)
  assert.notEqual(other.rev, proof.rev)
  await assert.rejects(s.verify({code:raw.replace("\ufffd","\ud800")}),/unpaired surrogate/)
  const b = await s.export_bundle({receipt:proof.receipt})
  assert.equal(b.source.code,raw)
  assert.equal(b.source.codeSha256,digest(raw))
  assert.equal((await s.export_bundle({rev:proof.rev})).source.code,raw)
  assert.equal((await s.verify_bundle({bundle:b})).exportHash,proof.exportHash)
})

test("verification and replay recheck the helper policy and Mathlib pin after the kernels finish", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const bundle = await s.export_bundle({code,profile:"project"})
  assert.equal(bundle.evidence.status,"audited")
  // Simulate changes in this test process only, never on disk.
  const launches = channel("child_process")
  let input: "manifest" | "head" = "manifest"
  let changed = false
  const observe = (event:unknown) => {
    const {process:child} = event as {process:ChildProcess}
    child.once("spawn",()=>{ if (child.spawnargs.includes("lean4lean")) changed = true })
  }
  const read = fs.readFile
  const mock = t.mock.method(fs,"readFile",async (...args:unknown[])=>{
    const bytes = await Reflect.apply(read,fs,args)
    return changed && input === "manifest" && String(args[0]).endsWith("/helpers.sha256") ? bytes + "\n" : bytes
  })
  const stat = syncFs.lstatSync
  const head = t.mock.method(syncFs,"lstatSync",(...args:unknown[])=>{
    const result = Reflect.apply(stat,syncFs,args)
    if (changed && input === "head" && String(args[0]).endsWith("/mathlib4/.git/HEAD"))
      return {...result, ctimeNs:0n}
    return result
  })
  syncBuiltinESMExports()
  launches.subscribe(observe)
  try {
    await assert.rejects(s.verify_bundle({bundle}),/policy mismatch/)
    assert.ok(changed)
    changed = false
    const live = await s.verify({code})
    assert.ok(changed)
    assert.equal(live.status,"incomplete")
    assert.equal(live.receipt,null)
    assert.match(live.diagnostics.join(" "),/policy mismatch/)
    input = "head"
    changed = false
    await assert.rejects(s.verify_bundle({bundle}),/Stale .*environment/)
    assert.ok(changed)
  } finally {
    launches.unsubscribe(observe)
    mock.mock.restore()
    head.mock.restore()
    syncBuiltinESMExports()
  }
})

test("a comparison links two checked exports, never a portable live handle", async t => {
  const s = new LeanService(process.cwd(), owners), reader = new LeanService(process.cwd())
  t.after(async()=>{await Promise.all([s.close(),reader.close()])})
  const noisy = code.replaceAll(/\bn\b/g,"x_1").replace("by rfl","by\n  have junk : True := trivial\n  rfl")
  const proof = await s.verify({code:noisy,challenge:"identity"})
  assert.ok(proof.receipt)
  const original = await s.export_bundle({receipt:proof.receipt,analyze:true})
  assert.ok(original.readability.findings.some(f=>f.kind==="generatedName"))
  const {candidate} = await s.simplify({rev:proof.rev})
  assert.ok(candidate)
  const edited = await s.verify({rev:candidate.rev,against:proof.receipt})
  assert.ok(edited.receipt)
  await assert.rejects(s.export_bundle({receipt:edited.receipt}), /original bundle/)
  const bundle = await s.export_bundle({receipt:edited.receipt,original})
  assert.equal(bundle.evidence.comparison?.originalBundleSha256,original.bundleSha256)
  assert.equal(bundle.readability.simplifiedFromExportHash,proof.exportHash)
  assert.ok(!JSON.stringify(bundle).includes(proof.receipt))
  assert.equal((await reader.verify_bundle({bundle})).comparison,"not-replayed")
  const linked = await reader.verify_bundle({bundle,original})
  assert.equal(linked.status,"audited")
  assert.equal(linked.comparison,"matched")
  for (const mutate of [
    b=>{b.evidence.comparison!.originalBundleSha256=zero},
    b=>{b.evidence.comparison!.originalExportHash=zero},
    b=>{b.evidence.comparison!.reduced=["identityN"]},
    b=>{b.evidence.comparison!.order=[]}
  ] as ((b:Bundle)=>void)[])
    await assert.rejects(reader.verify_bundle({bundle:change(bundle,mutate),original}))
})

test("project replay can move between checkouts, but not change library bytes", async t => {
  const base = await mkdtemp(join(scratch(),"bundle-project-"))
  const projects = [join(base,"a"),join(base,"b")]
  t.after(()=>rm(base,{recursive:true,force:true}))
  for (const dir of projects) await mkdir(dir)
  const [s,reader] = projects.map(p=>new LeanService(p))
  t.after(async()=>{
    await Promise.all([s.close(),reader.close()])
  })
  const [a,b] = projects.map(p=>join(p,".lake/build/lib/lean"))
  for (const dir of [a,b]) await mkdir(dir,{recursive:true})
  await writeFile(join(a,"Δ.lean"),"def offset : Nat := 3")
  const result = await compile(environment(projects[0],"core"),a,"Δ.lean",join(a,"Δ.olean"),new AbortController().signal)
  assert.equal(result.code,0,result.stderr)
  await copyFile(join(a,"Δ.olean"),join(b,"Δ.olean"))
  const bundle = await s.export_bundle({code:"theorem exampleN : offset = 3 := rfl",profile:"project",imports:["Δ"]})
  assert.equal(bundle.evidence.status,"audited",JSON.stringify(bundle.evidence))
  assert.deepEqual(bundle.toolchain.projectFiles?.map(f=>f.path),["Δ.olean"])
  assert.equal((await reader.verify_bundle({bundle})).status,"audited")
  await writeFile(join(b,"Δ.olean"),"modified")
  await assert.rejects(reader.verify_bundle({bundle}),/toolchain mismatch/)
})

test("replay snapshots mutable input, closes during compilation, and never revives", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const bundle = await s.export_bundle({code,witness:"not-applicable"})
  const copy = structuredClone(bundle)
  const replay = s.verify_bundle({bundle:copy})
  copy.source.code = "broken"
  assert.equal((await replay).witness,"not-applicable")
  const launches = channel("child_process")
  let stopped: Promise<void> | undefined
  const observe = (e:unknown) => {
    const {process:child} = e as {process:ChildProcess}
    child.once("spawn",()=>{
      if (child.spawnargs.includes("--plugin=/helpers/Admissions.so")) stopped ??= s.close()
    })
  }
  launches.subscribe(observe)
  try { await assert.rejects(s.verify_bundle({bundle}), /abort/i) }
  finally { launches.unsubscribe(observe) }
  assert.ok(stopped)
  await stopped
  await assert.rejects(s.verify_bundle({bundle}),/abort/i)
})

test("a project challenge must stay current through the last core witness check", async t => {
  const dir = await mkdtemp(join(scratch(),"bundle-owner-"))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const lib = join(dir,".lake/build/lib/lean")
  await mkdir(lib,{recursive:true})
  const s = new LeanService(dir,{identity:{...challenge,profile:"project"}})
  t.after(()=>s.close())
  const witness = {theoremName:"sample",witnessCode:"theorem sample (Q : Prop) (k : ∀ _ : Nat, Q) : Q := k 0"}
  const request = {code,challenge:"identity",witness}
  const bundle = await s.export_bundle(request)
  assert.equal(bundle.evidence.status,"verified")
  assert.equal(bundle.evidence.challenge?.challengeCode,undefined)
  const file = join(lib,"New.olean")
  const launches = channel("child_process")
  const observe = (event:unknown) => {
    const {process:child} = event as {process:ChildProcess}
    child.once("spawn",()=>{
      if (child.spawnargs.includes("Witness.lean")) writeFileSync(file,"new project input")
    })
  }
  launches.subscribe(observe)
  try {
    await assert.rejects(s.export_bundle(request), /Stale bundle environment/)
    await rm(file)
    await assert.rejects(s.verify_bundle({bundle}), /Stale bundle environment/)
  } finally { launches.unsubscribe(observe) }
})
