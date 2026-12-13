/*RADAR_FIXTURES*/
// One new worker per profile. Vary a real proof step, not an identical
// document or a change in a trailing comment. No timing-based pass/fail.
const lean = tools.lean
const profiles = ["core", "project", "radar", "mathlib"]
const results = []
const quantile = (a, p) => [...a].sort((x,y) => x-y)[Math.ceil(p*a.length)-1]
for (const profile of profiles) {
  const radar = profile === "mathlib" || profile === "radar"
  const code = radar ? formulas[0].code : "theorem same (n : Nat) : n = n := by\n  rfl"
  const call = async source => {
    const t = Date.now()
    const c = await lean.check({profile, code: source})
    if (!c.ok) throw Error(JSON.stringify(c.diagnostics))
    return {ms: Date.now()-t, worker: c.ms, warm: c.warm}
  }
  const cold = await call(code)
  if (cold.warm) throw Error("Expected a new worker")
  const edits = []
  const n = radar ? 40 : 20
  for (let i = 0; i < n; ++i) {
    const edit = radar ? code.replaceAll(/\bh\b/g, `step${i}`) :
      code.replace("rfl", `have step${i} := Eq.refl n\n  exact step${i}`)
    const c = await call(edit)
    if (!c.warm) throw Error("Unexpected worker restart")
    edits.push(c.ms)
  }
  results.push({profile,coldMs:cold.ms,coldWorkerMs:cold.worker,n,
    p50Ms:quantile(edits,.5),p95Ms:quantile(edits,.95),maxMs:Math.max(...edits),edits})
}
return {results}
