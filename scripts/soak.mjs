import assert from 'node:assert/strict'
import {withServer,clean} from './session.mjs'
import {buildProject,rebuildReward} from './project.mjs'
import {workflow,workflowChallenges} from '../test/workflow.ts'

const profiles = ['core','project','radar','mathlib']
const imports = profile => profile === 'project' ? ['Lab.Bellman'] : []
const challenges = {...workflowChallenges, policy:{
  targets:['policy'],code:'theorem policy (n : Nat) : n + 0 = n := by sorry'
}}

// Serialized as plain Code Mode, not calls to a stand-in tool implementation.
async function branches(lean,{profile,imports,round,edits,lemma}) {
  const timings = []
  const timed = async (op,arg)=>{
    const t = Date.now()
    const out = await lean[op](arg)
    timings.push([op,Date.now()-t,out.warm])
    return out
  }
  const revisions = new Set()
  const check = async (n,ok)=>{
    const code = `theorem branch (n : Nat) : n + ${n} = n + ${n} := by\n  ${ok?'rfl':'exact False.elim'}`
    const r = await timed('check',{profile,imports,code})
    if (r.ok!==ok || revisions.has(r.rev) || (!ok && !r.diagnostics.some(d=>d.severity===1)))
      throw Error('Wrong revision or diagnostics: '+JSON.stringify(r))
    revisions.add(r.rev)
    return r
  }
  const at = [{line:1,character:2}]
  const base = round * 1000
  // Four independent branches per session, deliberately sharing a declaration name.
  const fork = await Promise.all([1,2,3,4].map(n=>check(base+n,n%2===1)))
  for (let j=0; j<edits; j++) {
    const id = base+10+j
    const r = await check(id,j%4!==0)
    const [probe] = await timed('inspect',{rev:r.rev,at})
    if (!probe.goals?.some(g=>g.includes(String(id)))) throw Error('stale goal '+JSON.stringify(probe))
    const query = j%2 ? lemma : 'branch'
    const found = await timed('search',{rev:r.rev,query,by:'exact'})
    if (found.hits[0]?.name!==query) throw Error('missing '+query)
  }
  const late = await Promise.all(fork.map(({rev})=>timed('inspect',{rev,at})))
  if (!late.every(([p],i)=>p.goals?.some(g=>g.includes(String(base+i+1))))) throw Error('stale delayed probe')
  const cleaned = await Promise.all([1,2].map(i=>timed('simplify',{profile,imports,
    code:`theorem branch (n : Nat) : n + ${base+i} = n + ${base+i} := by\n  skip\n  rfl`})))
  if (!cleaned.every((r,i)=>r.candidate && r.candidate.code.includes(`+ ${base+i+1} =`) &&
      !r.candidate.code.includes('skip') && r.rev!==r.candidate.rev))
    throw Error('crossed simplification branches: '+JSON.stringify(cleaned))
  return {profile,timings,distinct:revisions.size}
}

async function finish(lean,{profile,imports}) {
  const timings = []
  const timed = async (op,input)=>{
    const t = Date.now()
    const r = await lean[op](input)
    timings.push([op,Date.now()-t,r.warm])
    return r
  }
  const {rev,ok} = await timed('check',{profile,imports,code:'theorem policy (n : Nat) : n + 0 = n := by rfl'})
  const proof = await timed('verify',{rev,challenge:'policy'})
  if (!ok || proof.status!=='verified' || proof.kernels.length!==2) throw Error(JSON.stringify(proof))
  const view = await timed('present',{receipt:proof.receipt})
  if (view.evidence.rev!==rev || view.status!=='verified') throw Error('receipt mismatch')
  const bundle = await timed('export_bundle',{receipt:proof.receipt})
  const replay = await timed('verify_bundle',{bundle})
  if (replay.status!=='verified' || replay.challenge!=='trusted' || replay.exportHash!==proof.exportHash)
    throw Error('bundle replay mismatch: '+JSON.stringify(replay))
  return {profile,timings,rev,receipt:proof.receipt}
}

function program(fn,profile,options={}) {
  return `return await (${fn})(tools.lean,${JSON.stringify({profile,imports:imports(profile),...options})})`
}

function stats(values) {
  const a = [...values].sort((a,b)=>a-b)
  const q = p => a[Math.ceil(a.length*p)-1]
  return {n:a.length,p50:q(.5),p95:q(.95),p99:q(.99),max:a.at(-1)}
}
function snapshot(m) {
  const {pids,...fields} = m
  return fields
}

const report = await withServer(async ({client,tree,create,execute,cwd})=>{
  const lib = await buildProject(cwd)
  const sessions = await Promise.all(Array.from({length:6},()=>create()))
  const stages = {}
  const ready = await Promise.all(sessions.map(s=>execute(s,'return {ready:search({namespace:"lean"}).items.length}')))
  assert.ok(ready.every(r=>r.ready===8))
  stages.ready = snapshot(tree.sample())
  // Inspect actual decoding, not the raw inputs recorded in toolCalls.
  const bound = await execute(sessions[0],`
    const {rev}=await tools.lean.check({code:"theorem probeBinding : True := trivial"})
    const found=await tools.lean.search({rev,query:"probeBinding",by:"exact"})
    const v=await tools.lean.verify({rev,challenge:"unconfigured"})
    return {local:found.hits[0]?.module, status:v.status, reason:v.diagnostics[0], receipt:v.receipt}`)
  assert.deepEqual(bound,{local:'Scratch',status:'incomplete',reason:'Unknown trusted challenge',receipt:null})
  const samples = []
  const loops = ['project','radar']
  const parallel = async (label,tasks) => {
    console.error(`${label}: ${tasks.length} concurrent sessions`)
    const done = await Promise.allSettled(tasks)
    const failures = done.flatMap((r,i)=>r.status==='rejected' ?
      [`session ${i}: ${r.reason.message} ${r.reason.cause?.message??''}`] : [])
    if (failures.length) throw Error(failures.join('\n'))
    return done.map(r=>r.value)
  }
  const branchesIn = round => profiles.map((profile,i)=>execute(sessions[i],
    program(branches,profile,{round,edits:15,lemma:['Nat.add_comm','Lab.expectation_bound','abs_add_le','Finset.sum_nonneg'][i]})))
  const first = await parallel('first',[
    ...branchesIn(1),
    ...loops.map((profile,i)=>execute(sessions[4+i],workflow(profile)))
  ])
  stages.first = snapshot(tree.sample())
  samples.push(...first.slice(0,4))
  const iterative = first.slice(4)
  for (const {profile,steps} of iterative)
    samples.push({profile,timings:steps.map(({op,ms})=>[op.split(':')[0],ms])})
  const verified = await parallel('second',[
    ...profiles.map((p,i)=>execute(sessions[i],program(finish,p))),
    ...loops.map((p,i)=>execute(sessions[4+i],program(branches,p,
      {round:2,edits:15,lemma:i?'mul_assoc':'Lab.expectation_bound'})))
  ])
  samples.push(...verified)
  stages.second = snapshot(tree.sample())
  const repeats = await parallel('third',branchesIn(3))
  samples.push(...repeats)
  stages.third = snapshot(tree.sample())
  const library = await execute(sessions[3],`
    const code="theorem finiteBound (s : Finset ℕ) (f : ℕ → ℝ) (h : ∀ i, 0 ≤ f i) : 0 ≤ ∑ i ∈ s, f i := by\\n  exact True.intro"
    const draft=await tools.lean.check({profile:"mathlib",code})
    const [probe]=await tools.lean.inspect({rev:draft.rev,at:[{line:1,character:8}]})
    const searches={}
    for(const [by,query] of [["name","Finset.sum_nonneg"],["type","Finset.sum LE.le"],["exact","Finset.sum_nonneg"]]){
      const t=Date.now()
      const r=await tools.lean.search({rev:draft.rev,by,query,count:5})
      searches[by]={ms:Date.now()-t,total:r.total,first:r.hits[0]?.name}
    }
    const fixed=await tools.lean.check({profile:"mathlib",
      code:code.replace("True.intro",searches.exact.first+" (fun i _ => h i)")})
    return {repaired:!draft.ok && fixed.ok && probe.expected?.includes("∑") &&
      probe.hover?.includes("True.intro") && probe.goals?.some(g=>g.includes("∑")),searches}`)
  assert.ok(library.repaired && library.searches.type.total>0 &&
    library.searches.name.first==='Finset.sum_nonneg',JSON.stringify(library))
  const stale = verified[1]
  await rebuildReward(cwd,lib)
  const invalidated = await execute(sessions[1],`
    const rev = ${JSON.stringify(stale.rev)}
    const [old,foreign,staleEdit] = await Promise.allSettled([
      tools.lean.inspect({rev,at:[{line:0,character:0}]}),
      tools.lean.present({receipt:${JSON.stringify(verified[0].receipt)}}),
      tools.lean.simplify({rev})])
    const next = await tools.lean.check({profile:"project",imports:["Lab.Bellman"],
      code:"theorem policy (n : Nat) : n + 0 = n := by rfl"})
    const added = await tools.lean.search({rev:next.rev,query:"Lab.newRevision",by:"exact"})
    const replay=await tools.lean.verify({rev:next.rev,against:${JSON.stringify(stale.receipt)}})
    return {stale:old.status==="rejected" && /stale/i.test(String(old.reason)),
      staleEdit:staleEdit.status==="rejected" && /stale/i.test(String(staleEdit.reason)),
      staleReceipt:replay.status==="incomplete" && !replay.receipt && !replay.comparison && /stale/i.test(replay.diagnostics[0]),
      foreign:foreign.status==="rejected" && /receipt/i.test(String(foreign.reason)),
      fresh:next.ok && next.rev!==rev && added.hits[0]?.module==="Lab.Reward"}`)
  assert.deepEqual(invalidated,{stale:true,staleEdit:true,staleReceipt:true,foreign:true,fresh:true})
  const timings = samples.flatMap(s=>s.timings.map(([op,ms,warm])=>({profile:s.profile,op,ms,warm})))
  const latency = {}
  for(const op of ['check','inspect','search','simplify','verify','present','export_bundle','verify_bundle'])
    latency[op] = stats(timings.filter(t=>t.op===op).map(t=>t.ms))
  for(const p of profiles) latency[p] = stats(timings.filter(t=>t.profile===p && t.op==='check').map(t=>t.ms))
  for(const warm of [true,false]) latency[warm?'warm':'cold'] = stats(timings.filter(t=>t.op==='check' && t.warm===warm).map(t=>t.ms))
  await Promise.all(sessions.map(s=>client.session.remove(s)))
  stages.removed = snapshot(await clean(tree))
  // Repeat create/use/delete on the same server. Detect steady FD growth
  // rather than mistaking OpenCode's first-use library and HTTP FDs for leaks.
  const fds = []
  for (let i=0;i<4;i++) {
    const s = await create()
    assert.ok((await execute(s,`return await tools.lean.check({code:"theorem cycle : True := trivial"})`)).ok)
    await client.session.remove(s)
    fds.push((await clean(tree)).rootFds)
  }
  assert.ok(!fds.slice(1).every((fd,i)=>fd>fds[i]),'root FD count grows with every deleted session')
  const last = await create()
  assert.ok((await execute(last,'return await tools.lean.check({code:"example : True := trivial"})')).ok)
  await client.location.reload()
  stages.unloaded = snapshot(await clean(tree))
  return {sessions:6,burst:16,distinct:samples.reduce((n,s)=>n+(s.distinct??0),0),library,
    iterative:iterative.map(r=>[r.name,r.status,r.tidy]),invalidated,latency,stages,fds,
    observedChildren:tree.seen,peak:tree.peak,timings}
},challenges)
console.log(JSON.stringify(report))
