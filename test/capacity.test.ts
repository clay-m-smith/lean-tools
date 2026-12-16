import assert from "node:assert/strict"
import test from "node:test"
import { budget, Capacity } from "../src/capacity.ts"
import { environment } from "../src/environment.ts"
import { finished, run, spawnLean } from "../src/sandbox.ts"
import { Transport } from "../src/transport.ts"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { scratch } from "../src/scratch.ts"
import { join } from "node:path"

test("pending admission can be cancelled; failure frees its slot for the next sibling", async () => {
  const pool = new Capacity(2)
  const signal = new AbortController().signal
  const cancel = new AbortController()
  let resume!: () => void
  const barrier = new Promise<void>(resolve=>{resume=resolve})
  const held = pool.run(signal,()=>barrier)
  let crash!: () => void
  const failed = pool.run(signal,async()=>{
    await new Promise<void>(resolve=>{crash=resolve})
    throw Error("test crash")
  })
  let calls = 0
  cancel.signal.addEventListener("abort",e=>e.stopImmediatePropagation())
  const stopped = pool.run(cancel.signal,async()=>++calls)
  const next = pool.run(signal,async()=>++calls)
  cancel.abort()
  await assert.rejects(stopped,{name:"AbortError"})
  assert.equal(calls,0)
  crash()
  await assert.rejects(failed,/test crash/)
  assert.equal(await next,1)
  resume()
  await held
})

test("cold admission holds its slot until the evicted worker actually exits", async () => {
  const pool = new Capacity(1)
  const signal = new AbortController().signal
  let reap!: () => void
  const exit = new Promise<void>(resolve=>{reap=resolve})
  const order: string[] = []
  const dispose = async () => { order.push("stop"); await exit; order.push("reaped") }
  await pool.run(signal,async()=>pool.idle(dispose))
  await pool.run(signal,async()=>pool.idle(dispose),()=>dispose)
  const task = pool.run(signal,async()=>order.push("spawn"))
  assert.deepEqual(order,["stop"])
  reap()
  await task
  assert.deepEqual(order,["stop","reaped","spawn"])
  const stop = new AbortController()
  const closing = pool.run(stop.signal,async()=>{await Promise.resolve(); stop.abort();return "late"})
  await assert.rejects(closing,{name:"AbortError"})
  assert.equal(await pool.run(signal,async()=>true),true)
})

test("a closing session supplies the next cold slot without evicting a warm sibling", async () => {
  const pool = new Capacity(2)
  const signal = new AbortController().signal
  const events: string[] = []
  let reap!: () => void
  const exit = new Promise<void>(resolve=>{reap=resolve})
  const a = async () => { events.push("evicted A") }
  const b = async () => {
    events.push("stopping B")
    await exit
    pool.exited(b)
    events.push("exited B")
  }
  for (const worker of [a,b]) await pool.run(signal,async()=>pool.idle(worker))
  const closing = pool.retire(b)
  const cold = pool.run(signal,async()=>events.push("spawn C"))
  await pool.run(signal,async()=>{events.push("reuse A"); pool.idle(a)},()=>a)
  assert.deepEqual(events,["stopping B","reuse A"])
  reap()
  await Promise.all([closing,cold])
  assert.deepEqual(events,["stopping B","reuse A","exited B","spawn C"])
})

test("losing either protocol pipe rejects the outstanding request even if the worker hangs", async () => {
  const env = environment(process.cwd(),"core")
  for (const close of ["exec 1>&-","read -r first; exec 0<&-"]) {
    const child = spawnLean(env,["/bin/sh","-c",`${close}; exec sleep 30`],{protocol:true})
    const exit = finished(child)
    const rpc = new Transport(child,()=>{})
    try {
      await assert.rejects(rpc.request("initialize",{},AbortSignal.timeout(5000)),/stdout|stdin|server exited/)
    } finally {
      rpc.dispose()
      await exit
    }
  }
})

test("an exited leader cannot hide the private memory of live threads", async t => {
  const work = await mkdtemp(join(scratch(),"threads-"))
  t.after(()=>rm(work,{recursive:true,force:true}))
  execFileSync("cc",["-O2","-pthread","test/leader-exit.c","-o",join(work,"threads")],
    {env:{...process.env,TMPDIR:work,TMP:work,TEMP:work}})
  const r = await run(environment(process.cwd(),"core"),["/work/threads"],
    new AbortController().signal,{work,privateBytes:4*1024**2})
  assert.equal(r.code,125)
  assert.match(r.stderr,/memory budget exhausted/)
  const server = spawnLean(environment(process.cwd(),"core"),["/work/threads","echo"],{work,protocol:true})
  const done = finished(server)
  server.stdin.end("x")
  let data = ""
  for await (const chunk of server.stdout) data += chunk
  assert.equal(data,"x")
  assert.equal(await done,0)
})

test("zero available memory fails closed, including after receiving a frame header", async t => {
  const env = environment(process.cwd(),"core")
  const child = spawnLean(env,["cat"])
  const exit = finished(child)
  const rpc = new Transport(child,()=>{})
  t.after(async()=>{rpc.dispose();await exit})
  const pending = rpc.request("initialize",{})
  child.stdout.emit("data",Buffer.from("Content-Length: 100\r\n\r\n{"))
  t.mock.method(process,"availableMemory",()=>0)
  assert.equal(budget().privateBytes,0)
  assert.throws(()=>spawnLean(env,["lean","--version"]),/memory/)
  child.stdout.emit("data",Buffer.from("}"))
  await assert.rejects(pending,/memory/)
})

test("private-memory and scratch pressure terminate only the failed sandbox", async () => {
  const env = environment(process.cwd(),"core")
  const signal = new AbortController().signal
  // Exercise the real guard with small *fixture* budgets. Never try to
  // exhaust host RAM or fill the host filesystem just to trigger a limit.
  const [memory, disk, ok] = await Promise.all([
    run(env,["lean","--stdin"],signal,{privateBytes:128*1024}),
    run(env,["/bin/sh","-ec",`lean --stdin <<'EOF'
import Lean
#eval do
  let h ← IO.FS.Handle.mk "/tmp/example.bin" .write
  for _ in [:10000] do h.putStr "a small repeated compiler artifact"
  h.flush
EOF`],signal,{scratchBytes:64*1024}),
    run(env,["lean","--version"],signal)
  ])
  assert.equal(memory.code,125)
  assert.match(memory.stderr,/memory budget exhausted/)
  assert.notEqual(disk.code,0)
  assert.match(disk.stdout+disk.stderr,/space left|resource exhausted|device full|no space/i)
  assert.equal(ok.code,0)
  assert.equal((await run(env,["lean","--version"],signal)).code,0)
})
