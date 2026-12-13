export const formulas = [
  {
    name: "radar_posterior_reduction",
    source: "range_doppler_psf/formulation.md:395-405",
    code: `theorem radar_posterior_reduction {d : ℕ}
    (P J G Q : Matrix (Fin d) (Fin d) ℂ)
    (hprior : P * J = 1) (hpost : (J + G) * Q = 1) :
    P - Q = P * G * Q := by
  have h := congrArg (fun X => P * X) hpost
  change P * ((J + G) * Q) = P * 1 at h
  rw [← mul_assoc, mul_add, hprior, add_mul, one_mul, mul_one] at h
  exact sub_eq_iff_eq_add.mpr (h.symm.trans (add_comm _ _))`,
    summary: "Given the prior and posterior inverse equations, the covariance reduction factors through the added information G. No inverse of G or commutation of matrices is required.",
    latex: String.raw`PJ=I,\quad (J+G)Q=I \quad\Longrightarrow\quad P-Q=PGQ`,
  },
  {
    name: "radar_normalized_trace_nonnegative",
    source: "radar_sim/inference.py:101-117",
    code: `theorem radar_normalized_trace_nonnegative {n : ℕ}
    (P Q : Matrix (Fin (n + 1)) (Fin (n + 1)) ℂ)
    (hred : ∀ x : Fin (n + 1) → ℂ,
      0 ≤ (∑ i, star (x i) * (∑ j, (P - Q) i j * x j)).re) :
    0 ≤ (∑ i, ((P - Q) i i).re) / ((n : ℝ) + 1) := by
  apply div_nonneg
  · apply Finset.sum_nonneg
    intro i _
    simpa [apply_ite (star : ℂ → ℂ), ite_mul, mul_ite] using
      hred (fun j => if j = i then 1 else 0)
  · positivity`,
    summary: "If the real part of every quadratic form of the reduction is nonnegative, testing each coordinate vector gives a nonnegative mean real diagonal before any numerical clipping.",
    latex: String.raw`D=n+1,\quad R=P-Q,\quad \forall x\in\mathbb C^D,\ \Re(x^H R x)\ge0 \quad\Longrightarrow\quad \frac{1}{D}\sum_{i=0}^{D-1}\Re R_{ii}\ge0`,
  },
  {
    name: "radar_power_loss_bound",
    source: "radar_sim/desired.py:107-135",
    code: `theorem radar_power_loss_bound {m : ℕ}
    (p t : Fin (2 * m + 1) → ℝ) (origin : Fin (2 * m + 1))
    (hp : ∀ i, 0 ≤ p i ∧ p i ≤ 1) (ht : ∀ i, 0 ≤ t i ∧ t i ≤ 1)
    (hp0 : p origin = 1) (ht0 : t origin = 1) :
    (∑ i, (p i - t i) ^ 2) ≤ 2 * (m : ℝ) := by
  refine le_trans (b := ∑ i : Fin (2 * m + 1),
    (1 - if i = origin then (1 : ℝ) else 0)) ?_ ?_
  · apply Finset.sum_le_sum
    intro i _
    by_cases hi : i = origin
    · simp [hi, hp0, ht0]
    · simp only [hi, ↓reduceIte, sub_zero]
      have h₁ := sub_nonneg.mpr ((sub_le_self (p i) (ht i).1).trans (hp i).2)
      have h₂ := sub_nonneg.mpr ((sub_le_self (t i) (hp i).1).trans (ht i).2)
      nlinarith [mul_nonneg h₁ h₂]
  · simp [Finset.sum_sub_distrib]`,
    summary: "On a flattened grid with m free pairs, two power arrays in [0,1] with a shared unit origin have total unit-weight squared error at most 2m. The bound does not require symmetry.",
    latex: String.raw`p,t\in[0,1]^{2m+1},\quad p_o=t_o=1 \quad\Longrightarrow\quad \sum_{i=0}^{2m}(p_i-t_i)^2\le 2m`,
  },
];
