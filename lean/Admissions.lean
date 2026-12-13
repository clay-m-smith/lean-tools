import Lean
import Lake.Check.Util

open Lean Elab

namespace LeanTools.Admissions

-- The saved environment of a declaration binder still contains `example` and
-- its auxiliaries. Only retained *local* declarations are export roots.
-- Imports used exclusively by an example must be traversed here too.
private def violation? (saved retained : Environment) (root : Name) : Option Name := Id.run do
  let mut todo := #[root]
  let mut seen : Std.HashSet Name := {}
  while h : 0 < todo.size do
    let name := todo.back
    todo := todo.pop
    if name == ``sorryAx then return some name
    if seen.contains name then continue
    seen := seen.insert name
    if !saved.isImportedConst name && retained.contains name then continue
    let some decl := saved.find? name | continue
    if decl.isAxiom && ![``propext, ``Classical.choice, ``Quot.sound].contains name then return some name
    -- Walk types, opaque values, mutual families and recursor rules directly,
    -- not the cached axiom summaries of imports (lean4#15226).
    let refs : StateM (Array Name) Unit :=
      Lake.Check.runForUsedConsts decl fun dep => modify (·.push dep)
    todo := (refs.run todo).2
  return none

-- Each solution gets its own compiler. A nested #guard_msgs may consume even
-- errors, so remember a positive result outside the inner message log.
initialize offending : IO.Ref (Option (Syntax × Name)) ← IO.mkRef none

private def report (stx : Syntax) (name : Name) : Command.CommandElabM Unit := do
  if name == ``sorryAx then
    Lean.logErrorAt stx (.tagged `LeanTools.admission "Lean Tools: admitted transient proof depends on sorryAx")
  else
    Lean.logErrorAt stx m!"Lean Tools: transient proof depends on forbidden axiom {name}"

private def checkTransient : Command.Linter where
  run stx := do
    -- Error recovery itself can synthesize admissions.
    if (← get).messages.hasErrors then return
    let retained := (← getEnv).setExporting false
    -- Only the current command's completed trees, including macro expansions.
    for tree in ← getInfoTrees do
      let admitted := tree.foldInfo (init := none) fun ctx info found => Id.run do
        if found.isSome then return found
        let .ofTermInfo ti := info | return none
        unless ti.isBinder do return none
        let .const name _ := ti.expr | return none
        if retained.contains name then return none
        return violation? (ctx.env.setExporting false) retained name
      if let some name := admitted then
        offending.set (some (stx, name))
        report stx name
        return

initialize Lean.Elab.Command.addLinter checkTransient
initialize Lean.Elab.Command.addModuleLinter { run := fun _ => do
  if !(← get).messages.hasErrors then
    if let some (stx, name) ← offending.get then
      report stx name }

end LeanTools.Admissions
