import type { Challenge } from "../src/verify.ts"

// Independent test contracts (not generated from candidate proof strings).
// Only statements and their dependencies are compared; the holes here are
// the challenge's obligations, never part of the solution's environment.
export const challenges: Record<string, Challenge> = {
  posterior: {
    profile: "radar", targets: ["radar_posterior_reduction"],
    code: `theorem radar_posterior_reduction {d : ℕ}
        (P J G Q : Matrix (Fin d) (Fin d) ℂ)
        (hprior : P * J = 1) (hpost : (J + G) * Q = 1) :
        P - Q = P * G * Q := by sorry`
  },
  trace: {
    profile: "radar", targets: ["radar_normalized_trace_nonnegative"],
    code: `theorem radar_normalized_trace_nonnegative {n : ℕ}
        (P Q : Matrix (Fin (n+1)) (Fin (n+1)) ℂ)
        (hred : ∀ x : Fin (n+1) → ℂ,
          0 ≤ (∑ i, star (x i) * (∑ j, (P-Q) i j * x j)).re) :
        0 ≤ (∑ i, ((P-Q) i i).re) / ((n : ℝ)+1) := by sorry`
  },
  power: {
    profile: "radar", targets: ["radar_power_loss_bound"],
    code: `theorem radar_power_loss_bound {m : ℕ}
        (p t : Fin (2*m+1) → ℝ) (origin : Fin (2*m+1))
        (hp : ∀ i, 0 ≤ p i ∧ p i ≤ 1) (ht : ∀ i, 0 ≤ t i ∧ t i ≤ 1)
        (hp0 : p origin = 1) (ht0 : t origin = 1) :
        (∑ i, (p i - t i)^2) ≤ 2 * (m : ℝ) := by sorry`
  }
}
