import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {permissions} from './native.mjs'
import {clean, result, until, withServer} from './session.mjs'
import {bundleHash, bundleSchema} from '../src/bundle-schema.ts'

const ask = [...permissions, {action:'lean_*',resource:'*',effect:'ask'}]
const check = `tools.lean.check({code:"theorem approval : True := trivial"})`
const single = `return await ${check}`
const triple = `return await Promise.all([${check},${check},${check}])`

const report = await withServer(async ({client:c,create,execute,start,tree,cwd})=>{
  const prompts = async (s,n=1,path=cwd,action='lean_check') => {
    const batch = await until(async()=>{
      const requests = await c.permission.list(s)
      return requests.length === n && requests
    },`${n} simultaneous permission requests`)
    for (const r of batch) {
      assert.equal(r.sessionID,s.sessionID)
      assert.equal(r.action,action)
      assert.equal(r.source.type,'tool')
      assert.deepEqual(r.resources,[path])
      assert.deepEqual(r.save,path === cwd ? [path] : [])
    }
    return batch
  }
  const reply = (s,r,decision) => c.permission.reply({...s,requestID:r.id,decision})
  const empty = s => until(async()=>!(await c.permission.list(s)).length,'settled approvals')
  const s = await create(ask)
  // No policy reply: decoding must reject invalid combinations before ask,
  // rather than silently discarding the conflicting property.
  const invalid = await execute(s,`return (await Promise.allSettled([
    tools.lean.verify({rev:"r",code:""}),
    tools.lean.verify({rev:"r",challenge:"policy",targets:["policy"]}),
    tools.lean.verify({rev:"r",against:"original",targets:["policy"]}),
    tools.lean.verify({rev:"r",against:"original",challenge:"policy"}),
    tools.lean.verify({rev:"r",order:[0]}),
    tools.lean.simplify({}),
    tools.lean.simplify({rev:"r",code:"theorem x : True := trivial"}),
    tools.lean.simplify({rev:"r",profile:"core"}),
    tools.lean.simplify({rev:"r",imports:["Init"]}),
    tools.lean.search({rev:"r",query:"Nat",profile:"core"}),
    tools.lean.export_bundle({receipt:"x",code:"theorem x : True := trivial"}),
    tools.lean.export_bundle({code:"theorem x : True := trivial",targets:["x","y"],
      witness:{theoremName:"w",witnessCode:"theorem w : True := trivial"}}),
    tools.lean.verify_bundle({bundle:{}})
  ])).map(r=>r.status)`)
  assert.deepEqual(invalid,Array(13).fill('rejected'))
  await empty(s)
  assert.equal(tree.sample().lean,0)
  const exportCall = await start(s,`return await tools.lean.export_bundle({code:"theorem basic : True := trivial"})`)
  await reply(s,(await prompts(s,1,cwd,'lean_export_bundle'))[0],'once')
  const bundle = result(await exportCall())
  assert.equal(bundle.evidence.status,'audited')
  // These inputs use well-formed persisted documents. It is the attempted
  // use as evidence (or as an ordered comparison pair) that must not prompt.
  function document(changes, witness = bundle.nonVacuityWitness) {
    const b = {...bundle, evidence:{...bundle.evidence,...changes}, nonVacuityWitness:witness}
    return bundleSchema.parse({...b,bundleSha256:bundleHash(b)})
  }
  const failed = document({status:'rejected'})
  const pair = {targets:['basic','second'],statements:[...bundle.evidence.statements,{name:'second',type:'True'}]}
  const witness = {theoremName:'w',witnessCode:bundle.source.code}
  const multi = document(pair,{status:'verified',...witness,witnessExportHash:bundle.evidence.exportHash})
  const original = document(pair)
  const swapped = document({...pair,status:'verified',challenge:{id:'pair',targets:pair.targets.toReversed(),
    digest:bundle.bundleSha256,challengeCodeSha256:bundle.source.codeSha256}})
  function linked(base, order, targets = base.evidence.targets) {
    return {original:base,bundle:document({targets,statements:base.evidence.statements,comparison:{
      originalExportHash:base.evidence.exportHash,originalBundleSha256:base.bundleSha256,order,reduced:[]}})}
  }
  const cases = [
    {bundle,original:bundle}, {receipt:'r',original:failed}, {receipt:'r',original:multi},
    linked(original,null,pair.targets.toReversed()), {receipt:'r',original,witness},
    {bundle:swapped}, {receipt:'r',original:swapped}, linked(original,[0]), linked(bundle,[0,0]), linked(bundle,[0,2])
  ]
  const extra = await execute(s,`const cases=${JSON.stringify(cases)}
    return (await Promise.allSettled(cases.map(input=>input.bundle
      ? tools.lean.verify_bundle(input) : tools.lean.export_bundle(input)))).map(r=>r.status)`)
  assert.deepEqual(extra,Array(cases.length).fill('rejected'))
  await empty(s)
  const replay = await start(s,`return await tools.lean.verify_bundle({bundle:${JSON.stringify(bundle)}})`)
  await reply(s,(await prompts(s,1,cwd,'lean_verify_bundle'))[0],'reject')
  assert.deepEqual((await replay()).metadata.toolCalls.map(call=>call.status),['error'])
  await empty(s)
  // A revision still needs its own approval after a one-shot inline call.
  const simplify = await start(s,`return await tools.lean.simplify({code:"theorem tidy : True := by trivial"})`)
  await reply(s,(await prompts(s,1,cwd,'lean_simplify'))[0],'once')
  const tidy = result(await simplify())
  assert.ok(tidy.ok && tidy.rev)
  const retry = await start(s,`return await tools.lean.simplify({rev:${JSON.stringify(tidy.rev)}})`)
  await reply(s,(await prompts(s,1,cwd,'lean_simplify'))[0],'reject')
  assert.deepEqual((await retry()).metadata.toolCalls.map(call=>call.status),['error'])
  await empty(s)
  assert.equal((await c.permission.saved.list()).length,0)
  const first = await start(s,single)
  await reply(s,(await prompts(s))[0],'once')
  assert.ok(result(await first()).ok)
  const concurrent = await start(s,triple)
  const requests = await prompts(s,3)
  assert.equal(new Set(requests.map(r=>r.id)).size,3)
  await Promise.all(requests.map(r=>reply(s,r,'once')))
  assert.ok(result(await concurrent()).every(x=>x.ok))
  assert.equal((await c.permission.saved.list()).length,0)
  const held = await create(ask)
  const separate = await start(held,single)
  const [isolated] = await prompts(held)
  const cancelled = await start(s,triple)
  await prompts(s,3)
  assert.ok((await c.session.interrupt({...s,resume:false})).interrupted)
  assert.equal((await cancelled()).error?.type,'aborted')
  await empty(s)
  assert.equal((await c.permission.saved.list()).length,0)
  assert.equal((await prompts(held))[0].id,isolated.id)
  await reply(held,isolated,'once')
  assert.ok(result(await separate()).ok)
  const denied = await start(s,triple)
  await reply(s,(await prompts(s,3))[0],'reject')
  const refusal = await denied()
  assert.equal(refusal.metadata.toolCalls.length,3)
  assert.ok(refusal.metadata.toolCalls.every(call=>call.status==='error'))
  await empty(s)
  const always = await start(s,single)
  await reply(s,(await prompts(s))[0],'always')
  assert.ok(result(await always()).ok)
  const saved = () => c.permission.saved.list()
  assert.deepEqual((await saved()).map(r=>[r.action,r.resource]),[['lean_check',cwd]])
  const again = await create(ask)
  assert.ok((await execute(again,single)).ok)
  await empty(again)
  const special = join(cwd,'**')
  await mkdir(special)
  const literal = await create(ask,special)
  const specialCall = await start(literal,single)
  await reply(literal,(await prompts(literal,1,special))[0],'always')
  assert.ok(result(await specialCall()).ok)
  assert.equal((await saved()).length,1,'wildcard must never become a saved approval')
  const normal = join(cwd,'a','b')
  const ambiguous = join(cwd,'a\\b')
  await mkdir(normal,{recursive:true})
  await mkdir(ambiguous)
  const rules = [...ask,{action:'lean_check',resource:normal,effect:'allow'}]
  const simple = await create(rules,normal)
  assert.ok((await execute(simple,single)).ok)
  const different = await create(rules,ambiguous)
  assert.equal((await c.session.get(different)).location.directory,ambiguous)
  const refusalPath = await execute(different,`const [r]=await Promise.allSettled([${check}])
    return {error:r.reason?.message}`)
  assert.match(refusalPath.error,/ambiguous/)
  await empty(different)
  await Promise.all([simple,different].map(s=>c.session.remove(s)))
  const rule = await create([...ask,{action:'lean_check',resource:'*',effect:'deny'}])
  assert.equal(await execute(rule,`if (!search({namespace:"lean"}).items.some(t=>t.path==="tools.lean.check")) return true
    const [r] = await Promise.allSettled([${check}]); return r.status==="rejected"`),true)
  for (const session of [rule,again,held,literal]) await c.session.remove(session)
  await c.session.update({...s,archived:true})
  const archived = await clean(tree)
  await c.session.update({...s,archived:false})
  assert.equal((await execute(s,single)).warm,false)
  const movedTo = join(cwd,'moved')
  await mkdir(movedTo)
  await c.session.move({...s,directory:movedTo})
  await until(async()=>(await c.session.get(s)).location.directory===movedTo,'moved session')
  const moved = await clean(tree)
  const afterMove = await start(s,single)
  const next = await until(async()=>(await c.permission.list(s))[0],'new directory approval')
  assert.deepEqual(next.resources,[movedTo])
  await reply(s,next,'once')
  assert.equal(result(await afterMove()).warm,false)
  await c.session.remove(s)
  const removed = await clean(tree)
  const t = await create()
  assert.ok((await execute(t,single)).ok)
  const pending = await create(ask)
  const interrupted = await start(pending,`return await Promise.all([1,2,3].map(()=>
    tools.lean.search({profile:"core",query:"Nat",by:"exact"})))`)
  await until(async()=>(await c.permission.list(pending)).filter(r=>r.action==='lean_search').length===3,
    'three approvals pending on unload')
  await c.location.reload()
  await empty(pending)
  const stopped = await interrupted()
  assert.ok(stopped.status==='error'||stopped.metadata?.error)
  const unloaded = await clean(tree)
  return {invalidBeforeAsk:invalid.length+extra.length,once:true,parallel:3,always:true,denied:true,cancelled:3,otherSession:true,
    simplify:{once:true,denied:true},bundles:{exportOnce:true,replayDenied:true},
    wildcardSaved:false,backslashRefused:true,archived:archived.lean,removed:removed.lean,moved:moved.lean,
    pendingOnUnload:3,unloaded:unloaded.lean}
})
console.log(JSON.stringify(report))
