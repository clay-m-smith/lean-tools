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
  // Measure separately to keep the 120-edit workload comparable.
  const analyze=[], clean=[]
  for (let i=0;i<n;i++) {
    const source=`theorem warm (n : Nat) : n + ${i} = n + ${i} := by\n  have x_1 := Eq.refl n\n  skip\n  rfl`
    const c=await lean.check({profile,code:source})
    if (!c.warm || !c.ok) throw Error(JSON.stringify(c))
    let start=Date.now()
    const review=await lean.simplify({rev:c.rev,mode:"analyze"})
    analyze.push(Date.now()-start)
    if (!review.warm || !review.ok || review.candidate || !review.findings.some(f=>f.kind==="generatedName"))
      throw Error(JSON.stringify(review))
    start=Date.now()
    const draft=await lean.simplify({rev:c.rev})
    clean.push(Date.now()-start)
    if (!draft.ok || !draft.warm || !draft.candidate || draft.rev===draft.candidate.rev ||
        !/by\s+rfl$/.test(draft.candidate.code))
      throw Error(JSON.stringify(draft))
  }
  results.push({profile,coldMs:cold.ms,coldWorkerMs:cold.worker,n,
    p50Ms:quantile(edits,.5),p95Ms:quantile(edits,.95),maxMs:Math.max(...edits),edits,
    analyze,clean,analyzeP95:quantile(analyze,.95),cleanP95:quantile(clean,.95)})
}
return {results}
