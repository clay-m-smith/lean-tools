import Lean
import Lake.Check.Util

open Lean Elab

namespace LeanTools.Admissions

-- The saved environment of a declaration binder still contains `example` and
-- its auxiliaries. Only retained *local* declarations are export roots.
-- Imports used exclusively by an example must be traversed here too.
private def admits (saved retained : Environment) (root : Name) : Bool := Id.run do
  let mut todo := #[root]
  let mut seen : Std.HashSet Name := {}
  while h : 0 < todo.size do
    let name := todo.back
    todo := todo.pop
    if name == ``sorryAx then return true
    if seen.contains name then continue
    seen := seen.insert name
    if !saved.isImportedConst name && retained.contains name then continue
    let some decl := saved.find? name | continue
    -- Walk types, opaque values, mutual families and recursor rules directly,
    -- not the cached axiom summaries of imports (lean4#15226).
    let refs : StateM (Array Name) Unit :=
      Lake.Check.runForUsedConsts decl fun dep => modify (·.push dep)
    todo := (refs.run todo).2
  return false

-- Each solution gets its own compiler. A nested #guard_msgs may consume even
-- errors, so remember a positive result outside the inner message log.
initialize offending : IO.Ref (Option Syntax) ← IO.mkRef none

private def checkTransient : Command.Linter where
  run stx := do
    -- Error recovery itself can synthesize admissions.
    if (← get).messages.hasErrors then return
    let retained := (← getEnv).setExporting false
    -- Only the current command's completed trees, including macro expansions.
    for tree in ← getInfoTrees do
      let admitted := tree.foldInfo (init := false) fun ctx info found => Id.run do
        if found then return true
        let .ofTermInfo ti := info | return false
        unless ti.isBinder do return false
        let .const name _ := ti.expr | return false
        if retained.contains name then return false
        return admits (ctx.env.setExporting false) retained name
      if admitted then
        offending.set (some stx)
        Lean.logErrorAt stx (.tagged `LeanTools.admission "Lean Tools: admitted transient proof depends on sorryAx")
        return

initialize Lean.Elab.Command.addLinter checkTransient
initialize Lean.Elab.Command.addModuleLinter { run := fun _ => do
  if !(← get).messages.hasErrors then
    if let some stx ← offending.get then
      Lean.logErrorAt stx (.tagged `LeanTools.admission "Lean Tools: admitted transient proof (sorryAx) in this module") }

end LeanTools.Admissions
