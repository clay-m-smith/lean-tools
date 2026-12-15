import assert from "node:assert/strict"
import test from "node:test"
import { bundleHash } from "../src/bundle-schema.ts"
import { LeanService } from "../src/service.ts"

const predicate = "def eligibleIndex (n : Nat) (i : Fin n) : Prop := i.val = 0"
const code = `${predicate}
theorem atZero (n : Nat) (i : Fin n) (h : eligibleIndex n i) : i.val = 0 := h`

const theoremName = "indexCase"
const statement = `theorem ${theoremName} (R : Prop)
    (k : ∀ (m : Nat) (j : Fin m) (_ok : eligibleIndex m j), R) : R`
const proof = "k 1 ⟨0, Nat.zero_lt_succ 0⟩ rfl"
const witnessCode = `${predicate}\n${statement} := ${proof}`

test("a dependent Church witness survives JSON replay, but rehashed substitutions do not", async t => {
  const issuer = new LeanService(process.cwd())
  const verifier = new LeanService(process.cwd())
  t.after(async () => { await Promise.all([issuer.close(), verifier.close()]) })

  const target = await issuer.verify({code})
  assert.ok(target.receipt && target.exportHash, JSON.stringify(target))
  const original = await issuer.export_bundle({receipt: target.receipt, witness: {theoremName, witnessCode}})
  const bundle: typeof original = JSON.parse(JSON.stringify(original))
  const witness = bundle.nonVacuityWitness
  assert.equal(witness.status, "verified")
  assert.equal(witness.theoremName, theoremName)
  assert.equal(witness.witnessCode, witnessCode)
  assert.match(witness.witnessExportHash ?? "", /^[a-f0-9]{64}$/)
  assert.equal(bundle.bundleSha256, bundleHash(bundle))
  const replay = await verifier.verify_bundle({bundle})
  assert.equal(replay.exportHash, target.exportHash)
  assert.equal(replay.witness, "verified")

  const unrelated = "theorem anotherCase : ∃ n : Nat, n = 0 := ⟨0, rfl⟩"
  const other = await issuer.verify({code: unrelated})
  assert.ok(other.receipt && other.exportHash, JSON.stringify(other))
  assert.notEqual(other.exportHash, witness.witnessExportHash)
  for (const replacement of [
    {theoremName: "anotherCase", witnessCode: unrelated, witnessExportHash: other.exportHash},
    {theoremName, witnessCode, witnessExportHash: other.exportHash}
  ]) {
    const forged = {...bundle, nonVacuityWitness: {...witness, ...replacement}}
    forged.bundleSha256 = bundleHash(forged)
    await assert.rejects(verifier.verify_bundle({bundle: forged}), replacement.theoremName)
  }
})

test("creation checks every condition, predicate definition and witness proof", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const target = await s.verify({code})
  assert.ok(target.receipt, JSON.stringify(target))
  const receipt = target.receipt
  for (const invalid of [
    witnessCode.replace(" (_ok : eligibleIndex m j)", "").replace(" rfl", ""),
    witnessCode.replace(proof, "by sorry"),
    witnessCode.replace(proof, "by admit"),
    `${predicate}\naxiom grant : ∀ P : Prop, P\n${statement} := grant R`,
    `theorem ${theoremName} : True := True.intro`,
    // The same proof still elaborates and the statement references the same name.
    witnessCode.replace("i.val = 0", "i.val = i.val")
  ]) {
    await assert.rejects(s.export_bundle({receipt, witness: {theoremName, witnessCode: invalid}}), invalid)
  }
})

test("a closed target cannot earn a verified witness via the empty continuation", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const target = await s.verify({code: "theorem closedFact : True := True.intro"})
  assert.ok(target.receipt, JSON.stringify(target))
  const witness = {theoremName: "emptyCase", witnessCode: "theorem emptyCase (R : Prop) (k : R) : R := k"}
  await assert.rejects(s.export_bundle({receipt: target.receipt, witness}))
})

test("a let or applied lambda cannot hide an impossible premise from the witness", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const sample = { theoremName:"sample", witnessCode:"theorem sample (Q : Prop) (k : ∀ _ : Nat, Q) : Q := k 0" }
  const checked = await s.verify({code:sample.witnessCode})
  assert.ok(checked.exportHash)
  for (const goal of ["let m := Nat.succ n; ∀ _ : m = 0, n = 42", "(fun m => m = 0 → n = 42) (Nat.succ n)"]) {
    const proof = await s.verify({code:`theorem empty (n : Nat) : ${goal} := fun h => False.elim (Nat.succ_ne_zero n h)`})
    assert.ok(proof.receipt,JSON.stringify(proof))
    await assert.rejects(s.export_bundle({receipt:proof.receipt,witness:sample}),/Witness mismatch/)
    const bundle = await s.export_bundle({receipt:proof.receipt})
    bundle.nonVacuityWitness = {status:"verified", ...sample, witnessExportHash:checked.exportHash}
    bundle.bundleSha256 = bundleHash(bundle)
    await assert.rejects(s.verify_bundle({bundle}),/Witness mismatch/)
  }
})

test("narrower policy also binds a witness, and comparisons reject forged original witnesses", async t => {
  const s = new LeanService(process.cwd())
  t.after(()=>s.close())
  const code = "theorem identityN (n : Nat) : n = n := rfl"
  const proof = await s.verify({code})
  assert.ok(proof.receipt)
  const original = await s.export_bundle({receipt:proof.receipt,witness:{theoremName:"sample",witnessCode:
    "theorem sample (Q : Prop) (k : ∀ _ : Nat, Q) : Q := k (Classical.choice (show Nonempty Nat from ⟨0⟩))"}})
  const narrow = structuredClone(original)
  narrow.evidence.allowedAxioms = []
  narrow.bundleSha256 = bundleHash(narrow)
  await assert.rejects(s.verify_bundle({bundle:narrow}),/Witness exceeds bundle axiom policy/)
  original.nonVacuityWitness.witnessExportHash = "0".repeat(64)
  original.bundleSha256 = bundleHash(original)
  const edit = await s.verify({code,against:proof.receipt})
  assert.ok(edit.receipt)
  await assert.rejects(s.export_bundle({receipt:edit.receipt,original}),/original witness export hash mismatch/)
})
