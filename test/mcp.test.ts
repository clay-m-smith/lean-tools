import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, rename, rm, symlink } from "node:fs/promises"
import { readFileSync, statfsSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test, { type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { bundleHash, type Bundle } from "../src/bundle-schema.ts"
import { digest } from "../src/environment.ts"
import { scratch } from "../src/scratch.ts"

const code = "theorem identityN (n : Nat) : n = n := by rfl"
const owner = {id:"identity",code:code.replace("rfl","sorry"),targets:["identityN"],publish:true}
const initialize = {protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"test",version:"1"}}
const kernels = ["leanchecker","lean4lean"]

const entry = join(import.meta.dirname,"../src/mcp.ts")
async function client(t: TestContext, challenge?: typeof owner, preload?: string, mode:"exact"|"global"|"both"="exact") {
  const dir = await mkdtemp(join(scratch(),"rpc-"))
  const root = join(dir,"projects")
  const project = join(root,"project")
  const tmp = join(dir,"scratch")
  await mkdir(project,{recursive:true})
  await mkdir(tmp)
  const child = spawn(process.execPath,[...preload ? ["--import", "data:text/javascript,"+encodeURIComponent(preload)] : [],entry],{
    cwd:mode === "global" ? project : process.cwd(),
    env:{PATH:process.env.PATH,TMPDIR:tmp,NODE_DISABLE_COMPILE_CACHE:"1",
      LEAN_MCP_PROJECT:mode === "global" ? undefined : project,
      LEAN_MCP_PROJECTS_ROOT:mode === "exact" ? undefined : root,
      LEAN_MCP_APPROVE:"1",LEAN_MCP_CHALLENGE:challenge && JSON.stringify(challenge)}
  })
  const exit = once(child,"close")
  let errors = "", id = 0
  child.stderr.on("data",chunk=>{errors+=chunk})
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  t.after(async()=>{
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    await exit
    await rm(dir,{recursive:true,force:true})
  })
  function send(method:string, params:unknown, requestId?:number) {
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:requestId,method,params})+"\n")
  }
  async function request(method:string, params:unknown, nullId=false) {
    const key = ++id
    send(method,params,key)
    const line = await lines.next()
    assert.ok(!line.done,errors)
    const message = JSON.parse(line.value)
    assert.equal(message.jsonrpc,"2.0")
    assert.equal(message.id,nullId ? null : key)
    return message
  }
  async function call(name:string,args:unknown,fail=false) {
    const reply = await request("tools/call",{name:"lean_"+name,arguments:args})
    if (fail) {
      assert.ok(reply.error || reply.result?.isError,JSON.stringify(reply))
      return
    }
    assert.ok(reply.result && !reply.result.isError,JSON.stringify(reply))
    const data = reply.result.structuredContent
    assert.deepEqual(JSON.parse(reply.result.content[0].text),data)
    assert.equal(data.dischargesEmpiricalClaim,false)
    return data.result
  }
  async function close() {
    child.stdin.end()
    assert.equal((await exit)[0],0,errors)
    assert.deepEqual(await readdir(tmp),[])
  }
  assert.equal((await request("initialize",initialize)).result.protocolVersion,initialize.protocolVersion)
  send("notifications/initialized",{})
  return {request,call,close,root,project,tmp,child,exit,send}
}

test("stdio refuses missing approval or root and malformed owner configuration",async()=>{
  for (const env of [{LEAN_MCP_PROJECT:process.cwd()},{LEAN_MCP_APPROVE:"1"},
    {LEAN_MCP_PROJECT:process.cwd(),LEAN_MCP_APPROVE:"1",LEAN_MCP_CHALLENGE:"{}"}]) {
    const child = spawn(process.execPath,["src/mcp.ts"],{env:{...env,NODE_DISABLE_COMPILE_CACHE:"1"}})
    child.stdin.end()
    const [status,signal] = await once(child,"close")
    assert.equal(signal,null)
    assert.notEqual(status,0)
  }
})

test("stdio pins directory identity and accepts no caller authority",async t=>{
  const c = await client(t,owner)
  assert.ok((await c.request("initialize",initialize)).error)
  for (const arg of [{approved:true},{project:c.project},{challenge:"identity"},{challenge:owner},{challenges:{}}])
    await c.call("verify",{code,...arg},true)
  await rename(c.project,c.project+".old")
  await mkdir(c.project)
  await c.call("check",{code},true)
  await c.close()
})

test("global mode pins the launch directory and its parent, ignoring client authority",async t=>{
  const c = await client(t,undefined,undefined,"global")
  const {rev,ok} = await c.call("check",{code})
  assert.ok(ok)
  for (const arg of [{project:c.root},{root:c.root},{cwd:c.root},{projectsRoot:c.root},
    {LEAN_MCP_PROJECT:c.root},{challenge:owner},{challenge:owner.id}])
    await c.call("verify",{rev,...arg},true)
  const proof = await c.call("verify",{rev})
  assert.equal(proof.status,"audited")
  assert.deepEqual(proof.kernels,kernels)
  // Preserve the project inode and path while replacing the approved parent.
  await rename(c.root,c.root+".old")
  await mkdir(c.root)
  await rename(join(c.root+".old","project"),c.project)
  await c.call("present",{receipt:proof.receipt},true)
  await c.close()
})

test("global startup rejects escapes, root itself, ambiguous pins and symlinks",async t=>{
  const dir = await mkdtemp(join(scratch(),"roots-"))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const root = join(dir,"projects"), sibling = root+"-other", project = join(root,"nested")
  await mkdir(project,{recursive:true})
  await mkdir(sibling)
  await symlink(sibling,join(root,"escape"))
  await symlink(root,join(dir,"alias"))
  for (const [cwd,base,pin] of [[sibling,root],[join(root,"escape"),root],[root,root],
    [project,"/"],[project,join(dir,"alias")],[project,"."],[project,root,""],[project,root,"/"],
    [project,root,join(root,"escape")]]) {
    const child = spawn(process.execPath,[entry],{cwd,env:{NODE_DISABLE_COMPILE_CACHE:"1",
      LEAN_MCP_APPROVE:"1",LEAN_MCP_PROJECTS_ROOT:base,LEAN_MCP_PROJECT:pin,PWD:project}})
    child.stdin.end()
    const [status,signal] = await once(child,"close")
    assert.equal(signal,null)
    assert.equal(status,2,JSON.stringify({cwd,base,pin}))
  }
})

test("explicit project wins even when launch cwd is outside the projects root",async t=>{
  const c = await client(t,undefined,undefined,"both")
  assert.ok((await c.call("check",{code})).ok)
  await rename(c.project,c.project+".old")
  await mkdir(c.project)
  await c.call("check",{code},true)
  await c.close()
})

test("all eight stdio tools, session isolation and adversarial owner replay",{timeout:120000},async t=>{
  const a = await client(t,owner,undefined,"global")
  const tools = (await a.request("tools/list",{})).result.tools
  assert.deepEqual(tools.map((x:{name:string})=>x.name).sort(),
    ["check","export_bundle","inspect","present","search","simplify","verify","verify_bundle"].map(n=>"lean_"+n))
  for (const tool of tools) {
    assert.ok(!("challenge" in tool.inputSchema.properties))
    assert.ok(!("allOf" in tool.inputSchema))
  }
  const {ok,rev} = await a.call("check",{code})
  assert.ok(ok)
  assert.equal((await a.call("inspect",{rev,at:[{line:0,character:code.indexOf("rfl")}]})).length,1)
  assert.ok((await a.call("search",{rev,query:"Nat.add_comm",by:"exact"})).hits.length)
  assert.ok((await a.call("simplify",{rev,mode:"analyze"})).ok)
  const proof = await a.call("verify",{rev})
  assert.equal(proof.status,"verified")
  assert.deepEqual(proof.kernels,kernels)
  const {receipt} = proof
  assert.equal((await a.call("present",{receipt})).lean,"import Lean\n"+code+"\n")
  const bundle:Bundle = await a.call("export_bundle",{receipt})
  const replay = await a.call("verify_bundle",{bundle})
  assert.equal(replay.status,"verified")
  assert.equal(replay.challenge,"trusted")
  assert.deepEqual(replay.kernels,kernels)
  await a.call("verify_bundle",{bundle,challenge:owner},true)
  const forged = structuredClone(bundle)
  forged.evidence.receipt = receipt
  forged.source.code = code.replace("by rfl","_root_.sorryAx _ false")
  forged.source.codeSha256 = digest(forged.source.code)
  forged.source.normalizedRev = digest("import Lean\n"+forged.source.code+"\n")
  forged.bundleSha256 = bundleHash(forged)
  const bad = await a.call("verify",{code:forged.source.code})
  assert.equal(bad.status,"rejected")
  assert.ok(bad.holes.some((hole:string)=>hole.includes("sorryAx")))
  assert.equal(bad.receipt,null)
  await a.call("verify_bundle",{bundle:forged},true)
  const skipped = structuredClone(bundle)
  skipped.evidence.kernels.pop()
  skipped.bundleSha256 = bundleHash(skipped)
  await a.call("verify_bundle",{bundle:skipped},true)
  await a.close()

  const b = await client(t,undefined,undefined,"global")
  await b.call("present",{receipt},true)
  await b.call("inspect",{rev,at:[]},true)
  const embedded = await b.call("verify_bundle",{bundle})
  assert.equal(embedded.status,"audited")
  assert.equal(embedded.challenge,"embedded")
  assert.deepEqual(embedded.kernels,kernels)
  await b.close()
  const conflict = await client(t,{...owner,code:"theorem identityN : True := by sorry"})
  await conflict.call("verify_bundle",{bundle},true)
  await conflict.close()

  // Kill the actual checker process at spawn. Require evidence that the
  // replay reached each checker despite the document's existing receipt.
  for (const kernel of kernels) {
    const failed = await client(t,owner,`
      import {channel} from "node:diagnostics_channel"
      import {writeFileSync} from "node:fs"
      channel("child_process").subscribe(({process:child})=>child.once("spawn",()=>{
        if (child.spawnargs.includes("${kernel}") && child.kill("SIGKILL"))
          writeFileSync(process.env.LEAN_MCP_PROJECT+"/killed","")
      }))`)
    await failed.call("verify_bundle",{bundle},true)
    assert.deepEqual(await readdir(failed.project),["killed"])
    await failed.close()
  }
})

test("host scratch avoids memory filesystems even when TMPDIR points to tmpfs",()=>{
  const saved = process.env.TMPDIR
  try {
    process.env.TMPDIR = "/dev/shm"
    assert.ok(![0x01021994,0x858458f6].includes(statfsSync(scratch()).type >>> 0))
  } finally {
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
  }
})

for (const mode of ["EOF","SIGTERM","cancel"]) test("stdio "+mode+" aborts a live audit and removes disk scratch",{timeout:20000},async t=>{
  const c = await client(t)
  c.send("tools/call",{name:"lean_verify",arguments:{code:"#eval IO.sleep 30000\n"+code}},100)
  // Observe only this MCP child's descendants. Lean can buffer diagnostics
  // until elaboration ends, so stdout is not a reliable readiness signal.
  function compiler(pid:number): number | undefined {
    try {
      if (readFileSync(`/proc/${pid}/comm`,"utf8").trim() === "lean") return pid
      for (const child of readFileSync(`/proc/${pid}/task/${pid}/children`,"utf8").trim().split(" ")) {
        if (!child) continue
        const found = compiler(Number(child))
        if (found) return found
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
  }
  let pid: number | undefined
  while (!(pid = compiler(c.child.pid!))) {
    t.signal.throwIfAborted()
    await delay(20)
  }
  if (mode === "EOF") await c.close()
  else if (mode === "SIGTERM") {
    c.child.kill("SIGTERM")
    assert.equal((await c.exit)[0],0)
    assert.deepEqual(await readdir(c.tmp),[])
  } else {
    c.send("notifications/cancelled",{requestId:100})
    while ((await readdir(c.tmp)).length) {
      t.signal.throwIfAborted()
      await delay(20)
    }
    assert.deepEqual((await c.request("ping",{})).result,{})
    await c.close()
  }
  assert.throws(()=>process.kill(pid!,0),{code:"ESRCH"})
})

test("stdio bounds inspection before dispatch",async t=>{
  const c = await client(t)
  const tools = (await c.request("tools/list",{})).result.tools
  const inspect = tools.find((tool:{name:string})=>tool.name === "lean_inspect")
  assert.equal(inspect.inputSchema.properties.at.maxItems,32)
  const at = Array(100000).fill({line:0,character:0})
  const reply = await c.request("tools/call",{name:"lean_inspect",arguments:{rev:"missing",at}})
  assert.equal(reply.result.isError,true)
  assert.match(reply.result.content[0].text,/at most 32 positions/)
  await c.close()
})

test("private challenge diagnostics stay out of verification and bundle evidence",async t=>{
  const marker = "privateOwnerIdentifier935"
  const c = await client(t,{...owner,publish:false,code:code.replace("rfl",marker)})
  for (const name of ["verify","export_bundle"]) {
    const result = await c.call(name,{code})
    const evidence = result.evidence ?? result
    assert.equal(evidence.status,"incomplete")
    assert.match(evidence.diagnostics.join(" "),/Private owner challenge failed to build/)
    assert.ok(!JSON.stringify(result).includes(marker))
  }
  await c.close()
})

test("bounded stdio sessions reject oversized frames and stop admitting calls", {timeout:15000}, async t=>{
  const c = await client(t)
  const huge = " ".repeat(16 * 1024 * 1024)
  const oversized = await c.request("ping",{huge},true)
  assert.equal(oversized.error.code,-32600)
  assert.deepEqual((await c.request("ping",{})).result,{})
  for (let i=0;i<256;i++) await c.call("check",{approved:true},true)
  const reply = await c.request("tools/call",{name:"lean_check",arguments:{code}})
  assert.equal(reply.result.isError,true)
  assert.match(reply.result.content[0].text,/budget exhausted/)
  await c.close()
})
