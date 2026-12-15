// Opt-in offline cross-repo check. Only the model is scripted; these are real
// OpenCode sessions, RF's v1 validator, and the live epistemic binding boundary.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {digest} from '../src/environment.ts'
import {clean, withServer} from './session.mjs'

if (process.argv.length !== 6) throw Error('Usage: node scripts/interop.mjs Bayes.lean RF_ROOT bind.ts NEW_DIRECTORY')
const [bayes, rf, bind, dir] = process.argv.slice(2).map(p=>resolve(p))
const source = await readFile(bayes, 'utf8')
const target = 'StageB.change'
const challenges = {bayes:{
  profile:'radar', targets:[target], publish:true,
  code:`namespace StageB
noncomputable def post (p l : ℝ) : ℝ := p*l / (1-p+p*l)
theorem change (p l : ℝ) (hp : 0 ≤ p) (hq : p < 1) (hl : 0 ≤ l) :
    post p l - p = p * (1-p) * (l-1) / (1-p+p*l) := by sorry
end StageB`
}}
const witness = {theoremName:'inhabitedChange', witnessCode:`theorem inhabitedChange :
    ∀ Q : Prop, (∀ p l : ℝ, 0 ≤ p → p < 1 → 0 ≤ l → Q) → Q :=
  fun _ k => k 0 0 le_rfl zero_lt_one le_rfl`}

await mkdir(dir,{mode:0o700})
const file = join(dir,'Bayes.bundle.json')
const cleanup = []
async function isolated(program, owners) {
  return withServer(async ({client,create,execute,tree})=>{
    const session = await create()
    const result = await execute(session,program)
    await client.session.remove(session)
    const {lean,guard,bwrap,audit,export:exports,leanchecker,lean4lean,temps,zombies} = await clean(tree)
    cleanup.push({lean,guard,bwrap,audit,exports,leanchecker,lean4lean,temps,zombies})
    return result
  }, owners)
}

const issued = await isolated(`return await tools.lean.export_bundle(${JSON.stringify({
  profile:'radar',code:source,challenge:'bayes',analyze:true,witness
})})`,challenges)
assert.equal(issued.evidence.status,'verified',JSON.stringify(issued.evidence))
assert.equal(issued.source.code,source)
assert.equal(issued.readability.analyzed,true)
assert.equal(issued.nonVacuityWitness.status,'verified')
assert.ok(!issued.originSessionReceipt && !issued.evidence.receipt)
await writeFile(file,JSON.stringify(issued,null,2)+'\n',{flag:'wx'})
const bytes = await readFile(file)
const bundle = JSON.parse(bytes)
const replay = `return await tools.lean.verify_bundle({bundle:${JSON.stringify(bundle)}})`
const portable = await isolated(replay,{})
const trusted = await isolated(replay,challenges)
assert.equal(portable.status,'audited')
assert.equal(portable.challenge,'embedded')
assert.equal(trusted.status,'verified')
assert.equal(trusted.challenge,'trusted')
for (const result of [portable,trusted]) {
  assert.equal(result.exportHash,bundle.evidence.exportHash)
  assert.equal(result.witness,'verified')
  assert.deepEqual(result.kernels,['leanchecker','lean4lean'])
  assert.equal(result.bundleSha256,bundle.bundleSha256)
}

const rfHash = execFileSync('python3',['-IB','-c',`
import json, sys, pathlib
sys.path.insert(0,sys.argv[1])
from rf_kit.commit import validate_lean_bundle_doc, compute_lean_bundle_sha256, _schema
assert _schema("lean-bundle") == json.loads((pathlib.Path(sys.argv[1]) / "schemas/lean-bundle.v1.json").read_bytes())
doc = json.load(sys.stdin)
errors = validate_lean_bundle_doc(doc)
if errors: raise ValueError(errors)
print(compute_lean_bundle_sha256(doc))
`,rf],{input:bytes,encoding:'utf8'}).trim()
assert.equal(rfHash,bundle.bundleSha256)

// The binder's expectedBundleSha256 refers to bytes on disk, NOT the
// canonical content digest. The empirical fixture is a separate measurement.
const {verifyEpistemicBindings} = await import(pathToFileURL(bind).href)
const fileHash = digest(bytes)
const n = Buffer.byteLength(source)
await writeFile(join(dir,'measurement.json'),JSON.stringify({bytes:n}),{flag:'wx'})
const spec = {claimId:'source-size',scope:'Bayes.lean',artifactPath:'measurement.json',valuePointer:'/bytes',
  expectedValue:n,unit:'bytes',measurementBoundary:'UTF-8 input file'}
const check = binding=>verifyEpistemicBindings({baseDir:dir,worktree:dir,input:{bindings:[binding]}})
const formal = await check({...spec,formalBundleRef:{schema:'lean-bundle/v1',bundlePath:'Bayes.bundle.json',
  expectedBundleSha256:fileHash,theoremName:target,expectedExportHash:trusted.exportHash,
  correspondenceScope:'Algebraic posterior update only; does not measure file size or real-world performance.',
  dischargesEmpiricalClaim:false}})
assert.equal(formal.ok,true,JSON.stringify(formal.issues))
const linked = formal.results[0].formalBundle
assert.equal(linked.verified,true)
assert.equal(linked.dischargesEmpiricalClaim,false)
const misuse = await check({...spec,artifactPath:'Bayes.bundle.json',valuePointer:'/evidence/visited',
  expectedValue:trusted.visited})
assert.equal(misuse.ok,false)
const refusal = misuse.issues.map(i=>i.code)
assert.ok(refusal.includes('FORMAL_BUNDLE_AS_EMPIRICAL_ARTIFACT'))
console.log(JSON.stringify({file,sourceHash:digest(source),rfHash,fileHash,portable,trusted,linked,refusal,cleanup}))
