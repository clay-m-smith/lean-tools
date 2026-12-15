/*RADAR_FIXTURES*/
const catalog = search({namespace: "lean"})
if (catalog.items.length !== 8 || !["simplify","export_bundle","verify_bundle"].every(name=>
  catalog.items.some(t=>t.path==="tools.lean."+name)))
  throw Error(JSON.stringify(catalog))
const lean = tools.lean
const must = (cond, detail) => { if (!cond) throw Error(JSON.stringify(detail)) }
// A statement match alone could also be obtained by resubmitting the noisy
// original. Check which revision and source the new receipt actually records.
const compareDraft = async ({rev,candidate}, original) => {
  must(candidate.rev !== rev, candidate)
  const audit = await lean.verify({rev:candidate.rev,against:original.receipt})
  must(audit.status==="audited" && audit.rev===candidate.rev && audit.receipt &&
    audit.receipt!==original.receipt && audit.comparison?.receipt===original.receipt &&
    audit.comparison.exportHash===original.exportHash && audit.kernels.length===2, audit)
  const shown = await lean.present({receipt:audit.receipt})
  must(shown.evidence.rev===candidate.rev && shown.evidence.receipt===audit.receipt &&
    shown.lean.endsWith("\n"+candidate.code+"\n"), shown)
  return audit
}
const names = ["posterior", "trace", "power"]
const results = []
let repaired
for (let i = 0; i < formulas.length; ++i) {
  const f = formulas[i]
  let code = f.code
  if (names[i] === "trace") {
    // A quadratic-form hypothesis does not directly solve the diagonal sum.
    const draft = code.replace("apply Finset.sum_nonneg", "exact hred")
    const lines = draft.split("\n")
    const line = lines.findIndex(s => s.includes("exact hred"))
    const bad = await lean.check({profile: "radar", code: draft})
    must(!bad.ok && bad.diagnostics.some(d => d.severity === 1 && d.range.start.line === line), bad)
    const [probe] = await lean.inspect({rev: bad.rev, at: [{line, character: lines[line].indexOf("exact")}]})
    must(probe.goals?.some(g => g.includes("⊢") && g.includes("∑")), probe)
    const hit = await lean.search({rev: bad.rev, query: "Finset.sum_nonneg", by: "exact"})
    must(hit.total === 1, hit)
    code = draft.replace("exact hred", "apply " + hit.hits[0].name)
    repaired = {name: f.name, line, lemma: hit.hits[0].name, draft: bad.rev}
  }
  const c = await lean.check({profile: "radar", code})
  must(c.ok && c.declarations.includes(f.name), c)
  if (repaired?.name === f.name) must(c.rev !== repaired.draft, c)
  const at = {line: f.code.split(":= by")[0].split("\n").length, character: 2}
  const [probe] = await lean.inspect({rev: c.rev, at: [at]})
  must(probe.goals && probe.goals.length, probe)
  const [local, lemma] = await Promise.all([
    lean.search({rev: c.rev, query: f.name, by: "exact"}),
    lean.search({rev: c.rev, query: ["mul_assoc", "Finset.sum_nonneg", "Finset.sum_le_sum"][i], by: "exact"})
  ])
  must(local.hits[0]?.name === f.name && lemma.hits.length, {local, lemma})
  const evidence = await lean.verify({rev: c.rev, challenge: names[i]})
  must(evidence.status === "verified" && evidence.scope === "exported-declarations" &&
    evidence.statements[0]?.name === f.name && evidence.exportHash && evidence.receipt && evidence.rev === c.rev &&
    evidence.kernels.length === 2 && evidence.visited > 0 && !evidence.holes.length, evidence)
  const p = await lean.present({receipt: evidence.receipt, summary: f.summary, latex: f.latex})
  must(p.status === "verified" && p.lean.includes(f.code) && p.evidence.receipt === evidence.receipt &&
    p.latex === f.latex && p.markdown.includes(f.name), p)
  // Exercise the full real proof, not a synthetic proof of a different goal.
  const noisy = code.replace(":= by\n", ":= by\n  have x_1 : True := by trivial\n  skip\n")
  const draft = await lean.simplify({profile:"radar", code:noisy, target:f.name})
  must(draft.ok && draft.candidate && draft.candidate.code.length < noisy.length &&
    !draft.candidate.code.includes("have x_1") && draft.findings.some(r=>r.kind==="deadHave"),draft)
  const equivalent = await compareDraft(draft,evidence)
  results.push({name:f.name, warm:c.warm, checkMs:c.ms, verifyMs:evidence.ms, visited:evidence.visited,
    axioms:evidence.axioms, lemma:lemma.hits[0].name, status:p.status, receipt:evidence.receipt,
    before:noisy.length, after:draft.candidate.code.length, cleanMs:draft.ms, comparisonMs:equivalent.ms})
}
const [a, b] = await Promise.all([
  lean.check({code:"theorem branch : True := by trivial"}),
  lean.check({code:"theorem branch : False := by trivial"})
])
must(a.ok && !b.ok && a.rev !== b.rev, {a,b})
const admitted = await lean.verify({code:"theorem hole : False := by sorry"})
must(admitted.status === "rejected" && admitted.axioms.includes("sorryAx") && !admitted.receipt, admitted)
const [forged] = await Promise.allSettled([lean.present({receipt:results[0].receipt+"0"})])
must(forged.status === "rejected", forged)
const alien = `theorem energy (x_1 y : ℝ) (spare : y < x_1) : 0 ≤ y^2 + x_1^2 := by
  have «aux✝» : 0 ≤ y^2 := sq_nonneg _
  have wasted := «aux✝»
  rw [add_comm]
  rw [add_comm]
  exact add_nonneg (sq_nonneg _) (sq_nonneg _)`
// No prior check or simplify of this source: verification must publish its rev.
const original = await lean.verify({code:alien,profile:"radar"})
must(original.status==="audited" && original.receipt, original)
const draft = await lean.simplify({rev:original.rev})
const kinds = draft.findings.map(f=>f.kind)
must(draft.candidate?.code.endsWith("by positivity") &&
  ["unusedHypothesis","generatedName","deadHave","redundantTactic","binderOrder"].every(k=>kinds.includes(k)), draft)
const automatic = await compareDraft(draft,original)
const human = `theorem energy (i q : ℝ) (h : i < q) : 0 ≤ i^2 + q^2 := by positivity`
const same = await lean.verify({code:human,profile:"radar",against:original.receipt,order:[1,0,2]})
must(same.status==="audited" && same.comparison?.receipt===original.receipt &&
  same.comparison.order.join()==="1,0,2" && same.kernels.length===2, same)
const rendered = await lean.present({receipt:same.receipt})
must(rendered.lean.includes(human) && rendered.evidence.comparison?.receipt===original.receipt, rendered)
const base = await lean.export_bundle({receipt:original.receipt,analyze:true})
const bundle = await lean.export_bundle({receipt:same.receipt,original:base})
must(base.readability.analyzed && base.readability.findings.length &&
  bundle.evidence.comparison.originalBundleSha256===base.bundleSha256, bundle)
const replay = await lean.verify_bundle({bundle,original:base})
must(replay.comparison==="matched" && replay.status==="audited" && replay.exportHash===same.exportHash, replay)
const weakened = await lean.verify({code:human.replace("(h : i < q) ",""),profile:"radar",
  against:original.receipt,order:[1,0]})
must(weakened.status==="rejected" && !weakened.receipt && !weakened.comparison, weakened)
return {results, passed: results.length, repaired, isolated:true, admitted:admitted.status, tampered:forged.status, replay,
  alien:{before:alien,after:draft.candidate.code,human,kinds,ms:draft.ms,automatic:automatic.status,
    comparison:same.comparison,dropped:weakened.status}}
