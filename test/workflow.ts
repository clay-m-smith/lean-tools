import type { Challenge } from "../src/verify.ts"

// A finite Markov reward process under a fixed policy. Build the diamond in order.
export const modules: { name: string, code: string }[] = [
  {
    name: "Lab.Data",
    code: `import Mathlib.Basic.Real.Basic
import Mathlib.Data.Fintype.Basic
import Mathlib.Algebra.BigOperators.Ring.Finset
import Mathlib.Algebra.Order.BigOperators.Group.Finset

structure Lab.Model (n : ℕ) where
  transition : Fin n → Fin n → ℝ
  reward : Fin n → Fin n → ℝ
  nonneg : ∀ i j, 0 ≤ transition i j
  normalized : ∀ i, (∑ j, transition i j) = 1
  discount : ℝ
  discount_nonneg : 0 ≤ discount
  discount_lt_one : discount < 1`
  },
  {
    name: "Lab.Reward",
    code: `import Lab.Data

noncomputable def Lab.expectedReward {n : ℕ} (M : Lab.Model n) (i : Fin n) : ℝ :=
  ∑ j, M.transition i j * M.reward i j`
  },
  {
    name: "Lab.Dynamics",
    code: `import Lab.Data

namespace Lab
variable {n : ℕ} (M : Model n)

noncomputable def expectedValue (v : Fin n → ℝ) (i : Fin n) : ℝ :=
  ∑ j, M.transition i j * v j

theorem expectation_bound {v w : Fin n → ℝ} {ε : ℝ}
    (h : ∀ j, v j ≤ w j + ε) (i : Fin n) :
    expectedValue M v i ≤ expectedValue M w i + ε := by
  unfold expectedValue
  calc
    _ ≤ ∑ j, M.transition i j * (w j + ε) :=
      Finset.sum_le_sum fun j _ => mul_le_mul_of_nonneg_left (h j) (M.nonneg i j)
    _ = _ := by
      simp only [mul_add, Finset.sum_add_distrib, ← Finset.sum_mul, M.normalized i, one_mul]
end Lab`
  },
  {
    name: "Lab.Bellman",
    code: `import Lab.Reward
import Lab.Dynamics

namespace Lab
variable {n : ℕ}

noncomputable def bellman (M : Model n) (v : Fin n → ℝ) (i : Fin n) : ℝ :=
  expectedReward M i + M.discount * expectedValue M v i

noncomputable def sweep (M : Model n) (v : Fin n → ℝ) : ℕ → Fin n → ℝ
  | 0 => v
  | k + 1 => bellman M (sweep M v k)
end Lab`
  }
]

// Trusted obligations are separate from the editable proof buffers below.
export const workflowChallenges: Record<string, Challenge> = {
  rl: {
    profile: "radar", targets: ["td_update_error"],
    code: `theorem td_update_error (q r γ v target α δ : ℝ)
        (ha : 0 ≤ α) (ha1 : α ≤ 1) (h : |r + γ * v - target| ≤ δ) :
        |(1 - α) * q + α * (r + γ * v) - target| ≤
          (1 - α) * |q - target| + α * δ := by sorry`
  },
  project: {
    profile: "project", imports: ["Lab.Bellman"], targets: ["bellman_sweep_bound"],
    code: `theorem bellman_sweep_bound {n : ℕ} (M : Lab.Model n)
        (v w : Fin n → ℝ) (ε : ℝ) (h : ∀ i, v i ≤ w i + ε) (k : ℕ) :
        ∀ i, Lab.sweep M v k i ≤ Lab.sweep M w k i + M.discount ^ k * ε := by sorry`
  }
}

const tasks = {
  radar: {
    name: "td_update_error", challenge: "rl", imports: [],
    summary: "A temporal-difference update blends the old error with a bound on the bootstrap target error.",
    draft: `theorem td_update_error (q r γ v target α δ : ℝ)
    (ha : 0 ≤ α) (ha1 : α ≤ 1) (h : |r + γ * v - target| ≤ δ) :
    |(1 - α) * q + α * (r + γ * v) - target| ≤
      (1 - α) * |q - target| + α * δ := by
  have step : (1 - α) * q + α * (r + γ * v) - target =
      (1 - α) * (q - target) + α * (r + γ * v - target) := by ring
  rw [step]
  refine le_trans (abs_add_le _ _) ?_
  rw [abs_mul, abs_mul, abs_of_nonneg (sub_nonneg.mpr ha1), abs_of_nonneg ha]
  exact h`,
    lemma: "add_le_add", args: "le_rfl (mul_le_mul_of_nonneg_left h ha)"
  },
  project: {
    name: "bellman_sweep_bound", challenge: "project", imports: ["Lab.Bellman"],
    summary: "After k Bellman sweeps, an initial one-sided uniform value gap is scaled by the kth power of the discount.",
    draft: `theorem bellman_sweep_bound {n : ℕ} (M : Lab.Model n)
    (v w : Fin n → ℝ) (ε : ℝ) (h : ∀ i, v i ≤ w i + ε) (k : ℕ) :
    ∀ i, Lab.sweep M v k i ≤ Lab.sweep M w k i + M.discount ^ k * ε := by
  induction k with
  | zero => simpa [Lab.sweep] using h
  | succ k ih =>
    intro i
    simp only [Lab.sweep, pow_succ', mul_assoc]
    unfold Lab.bellman
    rw [add_assoc, ← mul_add]
    apply add_le_add le_rfl
    exact ih i`,
    lemma: "mul_le_mul_of_nonneg_left", args: "(Lab.expectation_bound M ih i) M.discount_nonneg"
  }
}

export function workflow(profile: "radar" | "project"): string {
  return `const profile = ${JSON.stringify(profile)}
const {name, challenge, imports, summary, draft, lemma, args} = ${JSON.stringify(tasks[profile])}
const steps = []
const run = async (op, call) => {
  const start = Date.now()
  const result = await call()
  steps.push({op, ms: Date.now() - start})
  return result
}
const must = (ok, message, detail) => {
  if (!ok) throw Error(name + ": " + message + " " + JSON.stringify(detail))
}
const offset = draft.lastIndexOf("exact ")
const at = {line: draft.split("\\n").length - 1, character: offset - draft.lastIndexOf("\\n") - 1}
const bad = await run("check:draft", () => tools.lean.check({profile, imports, code: draft}))
must(!bad.ok && bad.diagnostics.some(d => d.range.start.line === at.line && d.message),
  "expected a diagnostic at the broken tactic", {at, bad})
const [probe] = await run("inspect", () => tools.lean.inspect({rev: bad.rev, at: [at]}))
must(probe?.goals?.length, "no open goal at the broken tactic", {at, probe})
const searchResult = await run("search", () => tools.lean.search({rev: bad.rev, query: lemma, by: "exact"}))
const hit = searchResult.hits[0]
must(hit?.name === lemma, "missing exact lemma " + lemma, searchResult)
const code = draft.slice(0, offset) + "exact " + hit.name + " " + args
const good = await run("check:revised", () => tools.lean.check({profile, imports, code}))
must(good.ok && good.rev !== bad.rev && good.declarations.includes(name), "repair failed", good)
const rev = good.rev
const proof = await run("verify", () => tools.lean.verify({rev, challenge}))
must(proof.status === "verified" && proof.rev === rev && proof.scope === "exported-declarations" &&
  proof.statements[0]?.name === name && proof.receipt && proof.exportHash && proof.visited > 0 &&
  proof.kernels.length === 2 && !proof.holes.length, "verification failed", proof)
const receipt = proof.receipt
const view = await run("present", () => tools.lean.present({receipt, summary}))
must(view.status === "verified" && view.evidence.receipt === receipt && view.evidence.rev === rev &&
  view.lean.includes(code) && view.markdown.includes(name), "receipt/source mismatch", view)
const noisy = code.replace(":= by\\n",":= by\\n  have x_1 : True := by trivial\\n  skip\\n")
const tidy = await run("simplify", () => tools.lean.simplify({profile,imports,code:noisy,target:name}))
const candidate = tidy.candidate
must(tidy.ok && candidate && candidate.rev!==tidy.rev && candidate.code.length < noisy.length && !candidate.code.includes("have x_1") &&
  tidy.findings.some(f=>f.kind==="deadHave"), "expected a shorter proof", tidy)
const refactor = await run("verify", () => tools.lean.verify({rev:candidate.rev,against:receipt}))
must(refactor.status==="audited" && refactor.rev===candidate.rev && refactor.receipt && refactor.receipt!==receipt &&
  refactor.comparison?.receipt===receipt && refactor.comparison.exportHash===proof.exportHash && refactor.kernels.length===2,
  "statement drift",refactor)
const shown = await run("present", () => tools.lean.present({receipt:refactor.receipt}))
must(shown.evidence.rev===candidate.rev && shown.evidence.receipt===refactor.receipt &&
  shown.lean.endsWith("\\n"+candidate.code+"\\n"), "wrong candidate source",shown)
return {name, profile, status: view.status, receipt, rev, steps,
  tidy:{before:noisy.length,after:candidate.code.length,ms:tidy.ms,comparisonMs:refactor.ms}}`
}
