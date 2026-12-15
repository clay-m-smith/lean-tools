import assert from 'node:assert/strict'
import {clean, until, withServer, result} from './session.mjs'

const ok = 'theorem healthy (n : Nat) : n = n := by rfl'
// A subprocess gives the harness an observable synchronization point *inside*
// tactic elaboration. The watchdog is not a success condition.
const blocked = `theorem interrupted : True := by
  run_tac do
    let _ ← IO.Process.output {cmd := "/usr/bin/sleep", args := #["120"]}
  trivial`
// The input elaborates immediately. Only a trial that actually removes the
// local binding enters sleep, while the document is on a speculative version.
const trial = `open Lean Elab Tactic
elab "waitIfPruned" : tactic => withMainContext do
  if ((← getLCtx).findFromUserName? \`marker).isNone then
    let _ ← IO.Process.output {cmd := "/usr/bin/sleep", args := #["120"]}
theorem trial : True := by
  have marker : True := trivial
  waitIfPruned
  trivial`
const call = (op,code) => `return await tools.lean.${op}({code:${JSON.stringify(code)}})`
const good = call('check',ok)
const report = await withServer(async ({client:c,create,execute,start,tree})=>{
  const a = await create()
  const b = await create()
  const pathological = [
    'theorem broken ( : Nat : True := by',
    'theorem loop (a : Nat) (f : Nat → Nat) (h : a = f a) : a = 0 := by simp only [h]',
    `set_option synthInstance.maxHeartbeats 2000
set_option maxRecDepth 64
class Need (n : Nat) : Prop where
  ok : True
instance loop (n : Nat) [Need (n+1)] : Need n := ⟨trivial⟩
#synth Need 0`,
    `set_option maxHeartbeats 1000
theorem spin : True := by repeat first | skip`
  ]
  const errors = async op => {
    const cases = await execute(a,`
      const inputs=${JSON.stringify(pathological)}
      const results=await Promise.all(inputs.map(code=>tools.lean.${op}({code})))
      return results.map(r=>({ok:r.ok,noCandidate:r.candidate===null,
        error:r.diagnostics.find(d=>d.severity===1)?.message}))`)
    assert.ok(cases.every(r=>r.ok===false && r.error),JSON.stringify(cases))
    if (op==='simplify') assert.ok(cases.every(r=>r.noCandidate),JSON.stringify(cases))
    assert.match(cases[1].error,/maximum recursion depth|heartbeats/)
    assert.match(cases[2].error,/typeclass.*heartbeats/)
    assert.match(cases[3].error,/tactic execution.*heartbeats/)
    return cases.map(r=>r.error.split('\n')[0])
  }
  const checkErrors = await errors('check')
  const simplifyErrors = await errors('simplify')
  const spike = await execute(a,`
    const code=Array.from({length:600},(_,i)=>"theorem spike"+i+" (n : Nat) : n + 0 = n := by simp").join("\\n")
    const r=await tools.lean.check({code})
    return {ok:r.ok,n:r.declarations.length,ms:r.ms,firstError:r.diagnostics.find(d=>d.severity===1)}`)
  assert.ok(spike.ok && spike.n>=600,JSON.stringify(spike))
  const entered = () => until(()=>tree.sample().pids.some(p=>p.comm==='sleep'),'tactic running')
  const left = (onlySibling=false) => until(()=>{
    const m=tree.sample()
    if (onlySibling && (m.workers!==1 || m.servers!==1)) return false
    return !m.pids.some(p=>p.comm==='sleep') && !m.temps && !m.zombies && m
  },'interrupted sandbox reaped')
  const cancelled = []
  // Four simultaneous pathological edits above can legitimately evict an
  // idle document on a two/three-slot host. Establish the healthy sibling
  // after that burst, then require uninterrupted reuse across every fault.
  const original = await execute(b,good)
  assert.ok(original.ok)
  for (const [op,code] of [['check',blocked],['verify',blocked],['simplify',blocked],['simplify',trial]]) {
    if (code===trial) assert.ok((await execute(a,call('check',trial))).ok)
    // Keep b the most recently used worker. A cold verifier can then
    // reclaim a's own idle slot even at the two-slot capacity floor.
    const before = await execute(b,good)
    assert.ok(before.warm && before.rev===original.rev && before.ok)
    const done = await start(a,call(op,code))
    await entered()
    const sibling = await execute(b,good)
    assert.ok(sibling.warm && sibling.rev===original.rev && sibling.ok,
      JSON.stringify({op,trial:code===trial,warm:sibling.warm,same:sibling.rev===original.rev,ok:sibling.ok,
        workers:tree.sample().workers,available:process.availableMemory()}))
    assert.ok(tree.sample().pids.some(p=>p.comm==='sleep'))
    const t = Date.now()
    assert.ok((await c.session.interrupt({...a,resume:false})).interrupted)
    const state = await done()
    assert.equal(state.error?.type,'aborted')
    await left(op==='simplify')
    const elapsed = Date.now()-t
    const recovery = await execute(a,op==='simplify'
      ? call('simplify','theorem recovered (p : Prop) (h : p) : p := by exact h') : good)
    assert.ok(recovery.ok)
    if (op==='simplify') {
      const stillLive = await execute(b,good)
      assert.ok(stillLive.warm && stillLive.rev===original.rev && stillLive.ok)
    }
    cancelled.push({op:code===trial?'simplify:trial':op,reapMs:elapsed,siblingMs:sibling.ms,recoveryMs:recovery.ms})
  }
  // Preserve a live sibling through both crashes. Only signal the worker
  // whose PID was not present before the cold lease in a new session.
  await c.session.remove(a)
  const crashes = []
  for (const role of ['workers','servers']) {
    const victim = await create()
    const baseline = await until(()=>{
      const m=tree.sample()
      return m.workers===1 && m.servers===1 && m
    },'only healthy sibling idle')
    const done = await start(victim,call('check',blocked))
    await entered()
    const targets = tree.sample().pids.filter(p=>p.role===role &&
      !baseline.pids.some(before=>before.pid===p.pid))
    assert.equal(targets.length,1,'only signal the unique owned process')
    const t = Date.now()
    process.kill(targets[0].pid,'SIGKILL')
    const failure = await done()
    assert.ok(failure.status==='error' || failure.metadata?.error ||
      !result(failure).ok, 'crash must not be reported as success')
    await left()
    const [recovery,sibling] = await Promise.all([execute(victim,good),execute(b,good)])
    assert.ok(recovery.ok && sibling.warm && sibling.rev===original.rev && sibling.ok)
    crashes.push({role,elapsedMs:Date.now()-t,recoveryMs:recovery.ms,siblingMs:sibling.ms})
    await c.session.remove(victim)
  }
  const final = await execute(b,call('verify',ok))
  assert.equal(final.status,'audited',JSON.stringify(final))
  // Unload with a live worker, not only an idle one.
  const pending = await start(b,call('check',blocked))
  await entered()
  await c.location.reload()
  const unloaded = await clean(tree)
  const stopped = await pending()
  assert.ok(stopped.status==='error' || stopped.metadata?.error)
  return {errors:checkErrors,simplifyErrors,spike,cancelled,crashes,
    final:final.status,afterUnload:{lean:unloaded.lean,zombies:unloaded.zombies,temps:unloaded.temps},
    peak:tree.peak}
})
console.log(JSON.stringify(report))
