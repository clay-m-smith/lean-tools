import assert from "node:assert/strict"
import test from "node:test"
import { LeanService } from "../src/service.ts"
import { revision } from "../src/environment.ts"
import { Verifier } from "../src/verify.ts"

function rejected(result: Awaited<ReturnType<LeanService["verify"]>>) {
  assert.equal(result.status, "rejected", JSON.stringify(result))
  assert.equal(result.receipt, null)
  assert.ok(result.comparison == null)
}

test("a verified statement permits α-renaming and explicit dependent reorder, not inherited verification", async t => {
  const statement = `theorem mapAt {n : Nat} (f : Fin n → Nat) (i j : Fin n)
    (h : i = j) : f i = f j`
  const s = new LeanService(process.cwd(), {
    map: { code: `${statement} := by sorry`, targets: ["mapAt"] }
  })
  t.after(() => s.close())
  const base = await s.verify({code: `${statement} := congrArg f h`, challenge: "map"})
  assert.equal(base.status, "verified")
  assert.ok(base.receipt && base.exportHash)
  const against = base.receipt
  const alpha = await s.verify({against, code: `theorem mapAt {m : Nat} (g : Fin m → Nat)
    (a b : Fin m) (e : a = b) : g a = g b := by rw [e]`})
  assert.equal(alpha.status, "audited")
  assert.equal(alpha.challenge, null)
  assert.deepEqual(alpha.comparison, {receipt: against, exportHash: base.exportHash, order: null, reduced: []})

  const candidate = await s.check({code: `theorem mapAt {m : Nat} (a b : Fin m)
    (e : a = b) (g : Fin m → Nat) : g a = g b := congrArg g e`})
  assert.ok(candidate.ok)
  const request = {rev: candidate.rev, against}
  rejected(await s.verify(request))
  rejected(await s.verify({...request, order: [0, 4, 1, 2, 3]})) // inverse permutation
  rejected(await s.verify({...request, order: [0, 2, 3, 4, 2]})) // duplicate

  // Old positions in new order, including the implicit size and the dependent equality.
  const order = [0, 2, 3, 4, 1]
  const expected = {receipt: against, exportHash: base.exportHash, order: [...order], reduced: []}
  const result = await s.verify({...request, order})
  assert.equal(result.status, "audited", JSON.stringify(result))
  assert.equal(result.challenge, null)
  assert.deepEqual(result.kernels, ["leanchecker", "lean4lean"])
  assert.ok(result.receipt && result.receipt !== against)
  const receipt = result.receipt
  assert.deepEqual(result.comparison, expected)
  order.reverse()
  assert.ok(result.comparison?.order)
  Reflect.set(result.comparison.order, 0, 99)
  Reflect.set(result.comparison, "receipt", "forged")
  const shown = await s.present({receipt})
  assert.deepEqual(shown.evidence.comparison, expected)
  assert.ok(shown.evidence.comparison?.order)
  Reflect.set(shown.evidence.comparison.order, 1, 99)
  assert.deepEqual((await s.present({receipt})).evidence.comparison, expected)
})

test("provability does not excuse changed hypotheses, conclusions, names or transitive definitions", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const code = `def cutoff : Nat := 100
def eligible (amount : Nat) : Prop := amount ≤ cutoff
theorem eligible_of_le (x y : Nat) (_pos : x ≠ 0) (h : x ≤ y) (hy : eligible y) :
    eligible x := Nat.le_trans h hy`
  const base = await s.verify({code, targets: ["eligible_of_le"]})
  assert.equal(base.status, "audited", JSON.stringify(base))
  assert.ok(base.receipt)
  const against = base.receipt
  for (const changed of [
    code.replace("(_pos : x ≠ 0)", ""),
    code.replace("x ≠ 0", "x = 0"),
    code.replace("eligible x :=", "eligible x ∧ x ≤ y :=").replace("Nat.le_trans h hy", "⟨Nat.le_trans h hy, h⟩"),
    code.replace("100", "101"),
    code.replace("eligible_of_le", "still_eligible")
  ]) {
    const checked = await s.check({code: changed})
    assert.ok(checked.ok, JSON.stringify(checked.diagnostics))
    rejected(await s.verify({rev: checked.rev, against}))
  }
  rejected(await s.verify({against, code: code.replace("Nat.le_trans h hy", "by sorry")}))
  const illicit = code.replace("theorem", "axiom grant : ∀ n, eligible n\ntheorem")
    .replace("Nat.le_trans h hy", "grant x")
  rejected(await s.verify({against, code: illicit}))
})

test("an audit fixes every target and only its issuing live session can resolve it", async t => {
  const s = new LeanService(process.cwd())
  const other = new LeanService(process.cwd())
  t.after(async () => { await Promise.all([s.close(), other.close()]) })
  const first = "theorem zero_right (x : Nat) : x + 0 = x := rfl"
  const code = `${first}\ntheorem zero_left (x : Nat) : 0 + x = x := Nat.zero_add x`
  const base = await s.verify({code, targets: ["zero_right", "zero_left"]})
  assert.equal(base.status, "audited")
  assert.ok(base.receipt)
  const receipt = base.receipt
  Reflect.set(base.targets, "length", 1)
  const full = await s.verify({code, against: receipt})
  assert.equal(full.status, "audited")
  assert.deepEqual(full.comparison, {receipt, exportHash: base.exportHash, order: null, reduced: []})
  rejected(await s.verify({code: first, against: receipt}))

  async function unavailable(service: LeanService, against: string) {
    let result
    try { result = await service.verify({code, against}) }
    catch { return }
    assert.equal(result.status, "incomplete")
    assert.equal(result.receipt, null)
    assert.ok(result.comparison == null)
  }
  await unavailable(s, base.rev)
  await unavailable(s, receipt + "0")
  await unavailable(other, receipt)
  await s.close()
  await unavailable(s, receipt)
})

test("leading lets and head β in a conclusion are definitional; an iff witness is not a match", async t => {
  const s = new LeanService(process.cwd())
  t.after(() => s.close())
  const code = "theorem diag (x y : Nat) (h : x = y) : x + 1 = y + 1 := by rw [h]"
  const base = await s.verify({code})
  assert.ok(base.receipt)
  const against = base.receipt
  const reformulate = (out: string) => code.replace("x + 1 = y + 1", out)
  const expanded = await s.verify({against, code: reformulate(
    "let a := x + 1; (fun b => a = b) (y + 1)").replace("by rw [h]", "by subst y; rfl")})
  assert.equal(expanded.status, "audited", JSON.stringify(expanded))
  assert.deepEqual(expanded.comparison?.reduced, ["diag"])
  const reversed = reformulate("let a := x + 1; (fun b => b = a) (y + 1)").replace("by rw [h]", "by subst y; rfl")
  assert.ok((await s.check({code:reversed})).ok)
  rejected(await s.verify({against, code: reversed}))
  const trap = `theorem diag (x y : Nat) (h : x = y) : True := trivial
theorem bridge (x y : Nat) (h : x = y) : x + 1 = y + 1 ↔ True :=
  ⟨fun _ => trivial, fun _ => by rw [h]⟩`
  assert.ok((await s.check({code:trap})).ok)
  rejected(await s.verify({against, code:trap}))
})

test("an additional β wrapper preserves the existing redex; direct verification snapshots inputs", async () => {
  const cwd = process.cwd(), verifier = new Verifier(cwd, {})
  const signal = new AbortController().signal
  const code = "theorem taut (n : Nat) : (fun q : Prop => q) True := trivial"
  const base = await verifier.verify(revision(cwd,{code}),{},signal)
  assert.ok(base.receipt)
  const source = revision(cwd,{code:code.replace("(fun q : Prop => q) True","(fun p : Prop => p) ((fun q : Prop => q) True)")})
  const request = {against:base.receipt,order:[0]}
  const pending = verifier.verify(source,request,signal)
  request.against = "altered"
  request.order[0] = 1
  source.text = "theorem taut : False := by sorry"
  const r = await pending
  assert.ok(r.receipt,JSON.stringify(r))
  const shown = verifier.present({receipt:r.receipt})
  assert.deepEqual(shown.evidence.comparison,{receipt:base.receipt,exportHash:base.exportHash,order:[0],reduced:["taut"]})
  assert.ok(shown.lean.includes("(fun p : Prop => p)"))

  const letCode = "theorem wrapped : let q := True; (fun p : Prop => p) q := trivial"
  const original = await verifier.verify(revision(cwd,{code:letCode}),{},signal)
  assert.ok(original.receipt)
  const wrapped = letCode.replace("p) q", "p) ((fun p : Prop => p) q)")
  const comparison = await verifier.verify(revision(cwd,{code:wrapped}),{against:original.receipt},signal)
  assert.equal(comparison.status,"audited",JSON.stringify(comparison))
  assert.deepEqual(comparison.comparison?.reduced,["wrapped"])
})
