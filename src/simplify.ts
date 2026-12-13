import { z } from "zod"
import { withText, type Revision } from "./environment.ts"

export type SimplifyOptions = { target?: string; mode?: "analyze" | "clean" }
const position = z.object({ line: z.int().nonnegative(), character: z.int().nonnegative() })
const range = z.object({ start: position, end: position })
export const finding = z.object({ target: z.string(), kind: z.string(), message: z.string(), range })
export const edit = z.object({ target: z.string(), range, replacement: z.string() })
export const readability = z.object({
  unsafe: z.array(z.string()), signatures: z.array(z.string()), findings: z.array(finding), redundantImports: z.array(z.string()),
  proofs: z.array(z.object({ name: z.string(), body: range, steps: z.array(range) }))
})
type Report = z.infer<typeof readability>
type Proof = Report["proofs"][number]
type Range = z.infer<typeof range>
type Span = { start: number; end: number }
type Plan = Span & {
  proof: Proof; steps: Span[]; eligible: number[]; removed: Set<number>
  body: string; best: string
}
type Trial = { plan: Plan; replacement: string }
type Check = Report | Range[] // full-document error locations on elaboration failure

// LSP positions and JS string offsets both count UTF-16 code units.
function offsets(text: string) {
  const starts = [0]
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1)
  function at({line, character}: Range["start"]) {
    const offset = starts[line] + character
    if (!(offset < (starts[line + 1] ?? text.length + 1))) throw Error("Invalid Lean source position")
    return offset
  }
  return (r: Range): Span => ({ start: at(r.start), end: at(r.end) })
}

// Prefer small, recognizable closers to opaque proof search. Only try expensive
// arithmetic tactics when the existing proof suggests that fragment.
function closers(body: string) {
  const options: string[] = []
  if (/nonneg|sq_pos|positivity|pow_pos/.test(body)) options.push("positivity")
  if (/\b(rfl|rw|simp|exact|refl)\b/.test(body)) options.push("rfl")
  if (/\b(exact|assumption|apply)\b/.test(body)) options.push("assumption")
  if (/True\.intro|\btrivial\b/.test(body)) options.push("trivial")
  if (/ring|mul_add|add_mul|pow_two|add_assoc|mul_assoc/.test(body)) options.push("ring")
  if (/\b(simp|rw|rewrite|simpa)\b/.test(body)) options.push("simp")
  if (/\b(omega|Nat|Int)\b/.test(body)) options.push("omega")
  if (/linarith|add_le_add|sub_nonneg|le_trans/.test(body)) options.push("linarith")
  if (/nlinarith|mul_nonneg/.test(body)) options.push("nlinarith")
  return options
}

// Try one combined change before paying for individual elaborations. A
// rejection splits the batch; each half starts from the last accepted text.
async function batches<T>(items: T[], attempt: (group: T[]) => Promise<boolean>,
    failed?: (item: T) => Promise<void>): Promise<void> {
  if (!items.length || await attempt(items)) return
  if (items.length === 1) return failed?.(items[0])
  const middle = Math.floor(items.length / 2)
  await batches(items.slice(middle), attempt, failed)
  await batches(items.slice(0, middle), attempt, failed)
}

function deletions(text: string, plan: Plan, remove: number[]): Trial {
  const dropped = new Set([...plan.removed, ...remove])
  let cursor = plan.start, shorter = ""
  for (const [i,step] of plan.steps.entries()) {
    if (!dropped.has(i)) continue
    shorter += text.slice(cursor, step.start)
    cursor = plan.steps[i+1].start
  }
  const replacement = (shorter + text.slice(cursor, plan.end))
    .replace(/^by\s+(rfl|trivial|assumption|positivity)$/, "by $1")
  return { plan, replacement }
}

// Only edit parser-identified proof expressions. The LSP is a source of
// *drafts*, never evidence of equivalence. verify(against) is independent.
export async function simplifyProofs(rev: Revision, options: SimplifyOptions, report: Report,
    recheck: (text: string) => Promise<Check>) {
  const shift = (p: Range["start"]) => ({ ...p, line: p.line - rev.lines })
  const local = (r: Range) => ({ start: shift(r.start), end: shift(r.end) })
  const selected = (name: string) => options.target === undefined || options.target === name
  const findings = report.findings.filter(f => selected(f.target)).map(f => ({ ...f, range: local(f.range) }))
  const blocked = [...report.unsafe]
  const proofs = report.proofs.filter(p => selected(p.name))
  if (options.target && !proofs.length && options.mode !== "analyze") blocked.push(`No editable tactic proof: ${options.target}`)
  const edits: z.infer<typeof edit>[] = []
  const result = { findings, blocked, redundantImports: report.redundantImports, edited: null as Revision | null, edits }
  if (blocked.length || options.mode === "analyze" || !proofs.length) return result
  const span = offsets(rev.text)
  const signatures = JSON.stringify(report.signatures)
  const names = JSON.stringify(report.proofs.map(p => p.name))
  function passes(check: Check) {
    return !Array.isArray(check) && !check.unsafe.length && JSON.stringify(check.signatures) === signatures &&
      JSON.stringify(check.proofs.map(p => p.name)) === names
  }
  // Keep every coordinate in the original source, even across successful
  // batches. Only parser-certified, non-overlapping RHSs enter the plan.
  const plans: Plan[] = []
  const source = (s: Span) => rev.text.slice(s.start, s.end)
  let limit = rev.prefix.length
  for (const proof of proofs.sort((a,b) => span(a.body).start - span(b.body).start)) {
    const {start, end} = span(proof.body)
    if (start < limit || start >= end || end >= rev.text.length) throw Error("Invalid Lean proof span")
    limit = end
    const body = rev.text.slice(start, end)
    if (!/^by\b/.test(body) || /--|\/-|"|\bcalc\b/.test(body)) continue
    const steps = proof.steps.map(span)
    if (steps.some((s,i) => s.start < (i ? steps[i-1].end : start + 2) || s.start >= s.end || s.end > end))
      throw Error("Invalid Lean tactic span")
    const eligible = steps.flatMap((s,i) =>
      i + 1 < steps.length && /^(?:have|let|skip|rw|rewrite|erw)\b/.test(source(s)) &&
      /^[\s;]*$/.test(rev.text.slice(s.end, steps[i+1].start)) ? [i] : [])
    plans.push({proof, start, end, steps, body, best:body, eligible, removed:new Set()})
  }
  let text = rev.text, loaded = text
  async function attempt(group: Trial[], rejected?: Set<Plan>) {
    const previous = group.map(({plan}) => plan.best)
    for (const {plan,replacement} of group) plan.best = replacement
    let cursor = 0, next = ""
    for (const p of plans) {
      next += rev.text.slice(cursor, p.start) + p.best
      cursor = p.end
    }
    loaded = next + rev.text.slice(cursor)
    const check = await recheck(loaded)
    if (passes(check)) {
      text = loaded
      return true
    }
    if (rejected && Array.isArray(check)) {
      // Locate errors in the *trial* text, after all preceding edits. Use
      // these only to discard guesses, never to approve the remaining ones.
      const offset = offsets(loaded)
      const errors = check.map(r => offset(r).start).sort((a,b) => a-b)
      let delta = 0, i = 0
      for (const p of plans) {
        const start = p.start + delta, end = start + p.best.length
        delta = end - p.end
        while (i < errors.length && errors[i] < start) i++
        if (i < errors.length && errors[i] < end) rejected.add(p)
      }
    }
    group.forEach(({plan},i) => { plan.best = previous[i] })
    return false
  }

  // Delete whole syntax nodes and separators, not lines or identifier
  // matches. For a long live alias chain, try cheap closers before bisection.
  await batches(plans.filter(p=>p.eligible.length), async group => {
    if (!await attempt(group.map(p=>deletions(rev.text,p,p.eligible)))) return false
    for (const p of group) p.removed = new Set(p.eligible)
    return true
  }, async plan => {
    const { eligible } = plan
    if (eligible.length === 1) return
    for (const tactic of closers(plan.body)) {
      if (!["rfl","assumption","trivial"].includes(tactic)) continue
      if (await attempt([{plan,replacement:`by ${tactic}`}])) return
    }
    const prune = async (indices: number[]) => {
      if (!await attempt([deletions(rev.text,plan,indices)])) return false
      for (const i of indices) plan.removed.add(i)
      return true
    }
    const middle = Math.floor(eligible.length / 2)
    await batches(eligible.slice(middle), prune)
    await batches(eligible.slice(0,middle), prune)
  })

  const pending = plans.filter(p=>p.steps.length > 1 ||
      /^by\s+(?:exact\s+\S+\s+\S|(?:simp|exact)\?|(?:rw|simp)\s+\[)/.test(p.body))
    .map(plan=>({plan, options:closers(plan.best).map(t=>`by ${t}`).filter(t=>t.length < plan.best.length)}))
  while (pending.some(p=>p.options.length)) {
    let trials = pending.flatMap(p=>p.options.length ? [{...p, replacement:p.options.shift()!}] : [])
    // Don't bisect a document full of unsuitable optional closers. Salvage
    // the unaffected group only if a fresh, complete recheck succeeds.
    const rejected = new Set<Plan>()
    if (!await attempt(trials, rejected)) {
      const rest = trials.filter(t => !rejected.has(t.plan))
      if (!rest.length || rest.length === trials.length || !await attempt(rest)) continue
      trials = rest
    }
    for (const trial of trials) trial.options.length = 0
  }
  // A rejected last trial must not leave an unchecked replay warm.
  if (text === rev.text) return result
  if (loaded !== text && !passes(await recheck(text))) {
    blocked.push("The proposed cleanup did not reproduce on recheck")
    return result
  }
  for (const {proof,steps,removed,best,body} of plans) {
    if (best === body) continue
    edits.push({ target: proof.name, range: local(proof.body), replacement: best })
    for (const i of removed) {
      const binding = /^(have|let)\b/.test(source(steps[i]))
      findings.push({ target: proof.name, range: local(proof.steps[i]),
        kind: binding ? "deadHave" : "redundantTactic",
        message: "Removable in the proposed cleanup; the shorter proof still elaborates." })
    }
  }
  result.edited = withText(rev, text)
  return result
}
