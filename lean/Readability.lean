import Lean
import Lake.Check.Util

open Lean Elab Lsp Server RequestM

namespace LeanTools.Readability

structure Query where
  textDocument : TextDocumentIdentifier
  profileImports : Array String
  extraImports : Array String
  deriving FromJson

instance : FileSource Query where
  fileSource p := p.textDocument.uri

private structure Proof where
  name : String
  body : Lsp.Range
  steps : Array Lsp.Range
  deriving ToJson

private structure Finding where
  target : String
  kind : String
  message : String
  range : Lsp.Range
  deriving ToJson

private def originalRange? (stx : Syntax) : Option Syntax.Range := do
  let .original .. := stx.getHeadInfo | none
  let .original .. := stx.getTailInfo | none
  stx.getRange?

-- Only the command parser's own RHS can become an edit site. In particular,
-- don't unwrap macro expansions, `where` clauses or termination annotations.
private def proof? (text : FileMap) (name : String) (val : Syntax) : Option Proof := do
  guard (val.isOfKind ``Parser.Command.declValSimple)
  let rhs := val[1]
  guard (rhs.isOfKind ``Parser.Term.byTactic && !rhs.hasMissing)
  let body ← originalRange? rhs
  guard (val.getTailPos? == some body.stop)
  let seq : TSyntax ``Parser.Tactic.tacticSeq := ⟨rhs[1]⟩
  let tactics ← match seq with
    | `(tacticSeq| { $t;* }) | `(tacticSeq| $t;*) => some t.getElems
    | _ => none
  let steps ← tactics.mapM fun t => do
    let r ← originalRange? t.raw
    guard (body.includes r)
    return text.utf8RangeToLspRange r
  return ⟨name, text.utf8RangeToLspRange body, steps⟩

private structure Binder where
  decl : LocalDecl
  range : Syntax.Range
  shadows : Bool

private structure Facts where
  declarations : Array (Name × Syntax × Environment) := #[]
  binders : Array Binder := #[]
  positions : Std.HashSet Nat := {}
  firstUse : Std.HashMap FVarId String.Pos.Raw := {}
  casts : Array Syntax.Range := #[]
  suggestions : Array Lsp.TextEdit := #[]
  admitted : Bool := false

-- Like Linter.getNewDecls, but retain the source and the saved environment
-- (e.g. for `example`). The signature and proof can emit different fvars for
-- one binder: keep its first, signature-side occurrence for use-site matching.
private def collect (result? : Option Syntax.Range) (ctx : ContextInfo) (i : Info)
    (f : Facts) : Facts := Id.run do
  if let .ofCustomInfo { value, .. } := i then
    if let some tip := value.get? Meta.Tactic.TryThis.TryThisInfo then
      return { f with suggestions := f.suggestions.push tip.edit }
  let .ofTermInfo ti := i | return f
  if ti.expr.isSorry then return { f with admitted := true }
  if ti.isBinder then
    if let .const n _ := ti.expr then
      return { f with declarations := f.declarations.push (n, ti.stx, ctx.env) }
  let some result := result? | return f
  if ti.stx.isOfKind ``Parser.Term.app && ti.expr.isApp then
    if let some n := ti.expr.getAppFn.constName? then
      if [``Eq.mp, ``Eq.mpr, ``Eq.ndrec, ``Eq.rec, ``cast].contains n then
        if let some r := originalRange? ti.stx then
          return { f with casts := f.casts.push r }
  let .fvar id := ti.expr | return f
  -- A bare `intro` has no identifier: the binder is attached to the tactic.
  unless ti.stx.isIdent || (ti.isBinder && ti.stx.isOfKind ``Parser.Tactic.intro) do return f
  let some r := originalRange? ti.stx | return f
  unless ti.isBinder do
    unless result.includes r do return f
    let p := min r.start (f.firstUse[id]?.getD r.start)
    return { f with firstUse := f.firstUse.insert id p }
  if f.positions.contains r.start.byteIdx then return f
  let some d := ti.lctx.find? id | return f
  if d.isImplementationDetail then return f
  let shadows := ti.lctx.any fun prev =>
    prev.index < d.index && !prev.isImplementationDetail && prev.userName == d.userName
  return { f with
    binders := f.binders.push ⟨d, r, shadows⟩
    positions := f.positions.insert r.start.byteIdx }

private def generated (n : Name) : Bool := Id.run do
  if n.hasMacroScopes || n.isInaccessibleUserName then return true
  let .str _ s := n | return false
  return s.contains '_' && (s.splitOn "_").getLast?.any (·.isNat)

private def inspectTheorem (text : FileMap) (d : Syntax) (thm : TheoremVal)
    (facts : Facts) (proof : Option Proof) : MetaM (Array Finding) := do
  let target := thm.name.toString
  let atRange := fun (r : Syntax.Range) kind msg =>
    Finding.mk target kind msg (text.utf8RangeToLspRange r)
  let some id := originalRange? d[1][0] | return #[]
  let some command := d.getRange? | return #[]
  let some header := d[2].getRange? | return #[]
  let mut out := #[]
  if generated d[1][0].getId then
    out := out.push (atRange id "generatedName" "This theorem name looks generated.")
  let mut named : Std.HashMap Name (Option Binder) := {}
  for b in facts.binders do
    let n := b.decl.userName
    -- Section variables may have been introduced in a preceding command.
    if header.includes b.range || b.range.stop <= command.start then
      named := named.insert n (if named.contains n then none else some b)
    unless command.includes b.range do continue
    if n.hasMacroScopes then
      out := out.push (atRange b.range "generatedName" "This binder has an inaccessible generated name.")
    else if generated n then
      out := out.push (atRange b.range "generatedName" s!"Binder `{n}` looks generated or inaccessible.")
    if b.shadows then
      out := out.push (atRange b.range "shadow" s!"`{n}` shadows an earlier local in scope.")
  let steps := (proof.map (·.steps.size)).getD 0
  let args := thm.type.getForallBinderNames
  if args.length >= 8 then
    out := out.push (atRange id "complexity" s!"The statement has {args.length} parameters and premises.")
  if steps >= 8 then
    out := out.push (atRange id "complexity" s!"The proof has {steps} top-level tactic steps.")
  for r in facts.casts do
    if command.includes r then
      out := out.push (atRange r "opaqueExpression" "Explicit equality transport: consider a named equality or a rewrite.")
  for stx in d[3].topDown (firstChoiceOnly := true) do
    unless stx.isOfKind ``Parser.Term.byTactic do continue
    let some r := originalRange? stx | continue
    let range := text.utf8RangeToLspRange r
    if d[3].isOfKind ``Parser.Command.declValSimple && d[3][1].getRange? == some r then continue
    let lines := range.end.line - range.start.line + 1
    if lines >= 5 then
      out := out.push (atRange r "complexity" s!"This nested proof spans {lines} lines; consider extracting a named lemma.")
  if let some p := proof then
    for tip in facts.suggestions do
      if p.steps.contains tip.range then
        out := out.push ⟨target, "suggestion", tip.newText, tip.range⟩
  -- Only match unambiguous names. Align the actual value with the statement
  -- positionally, including implicit and section arguments. Tactics such as
  -- `assumption` can use a premise without any textual reference to its name.
  let mut seen : NameSet := {}
  for n in args do
    if seen.contains n then named := named.erase n
    seen := seen.insert n
  let admitted := facts.admitted || thm.value.hasSorry
  Meta.forallTelescope thm.type fun xs _ => do
    let mut out := out
    let mut value := thm.value
    let mut prior : Std.HashMap Expr (Name × String.Pos.Raw) := {}
    for x in xs do
      let arg ← x.fvarId!.getDecl
      let n := arg.userName
      let current := value.consumeMData
      if let .lam _ _ body _ := current then value := body
      let some (some b) := named[n]? | continue
      if !admitted && current.isLambda then
        if (← Meta.isProp arg.type) && !value.hasLooseBVar 0 then
          out := out.push (atRange b.range "unusedHypothesis" s!"The elaborated proof does not use premise `{n}`.")
      unless arg.binderInfo.isExplicit && d[2][0].getRange?.any (·.includes b.range) do continue
      let some pos := facts.firstUse[b.decl.fvarId]? | continue
      if let some (prev, p) := prior[arg.type]? then
        if pos < p then
          out := out.push (atRange b.range "binderOrder"
            s!"Consider binder order: `{n}` appears before `{prev}` in the conclusion but is declared later.")
      prior := prior.insert arg.type (n, pos)
    return out

private structure Screen where
  visited : NameHashSet := {}
  admitted : Bool := false
  reasons : Array String := #[]

-- A warm screen, not a certificate. Share the dependency walk across roots
-- but not transient local names: unrelated `example`s can reuse the same name.
private def checkDependencies (env : Environment) (roots : Array Name) (screen : Screen)
    (transient := false) : RequestM Screen := do
  let mut screen := screen
  let mut localSeen : NameHashSet := {}
  let mut todo := roots
  let mut count := 0
  while h : 0 < todo.size do
    if count % 256 == 0 then checkCancelled
    count := count + 1
    let n := todo.back
    todo := todo.pop
    if transient && !env.isImportedConst n then
      if localSeen.contains n then continue
      localSeen := localSeen.insert n
    else
      if screen.visited.contains n then continue
      screen := { screen with visited := screen.visited.insert n }
    if n == ``sorryAx then
      screen := { screen with admitted := true }
      continue
    let some ci := env.find? n | do
      screen := { screen with reasons := screen.reasons.push s!"Unresolved dependency: {n}" }
      continue
    if let .axiomInfo .. := ci then
      unless [``propext, ``Classical.choice, ``Quot.sound].contains n do
        screen := { screen with reasons := screen.reasons.push s!"Disallowed axiom: {n}" }
    let refs : StateM (Array Name) Unit :=
      Lake.Check.runForUsedConsts ci fun dep => modify (·.push dep)
    todo := (refs.run todo).2
  return screen

-- Positive redundancy evidence only: lack of a referenced constant would
-- miss syntax, instance, notation or tactic imports. Never remove a profile
-- import, or change the loaded environment during a document lease.
private def redundantImports (env : Environment) (q : Query) : RequestM (Array String) := do
  if q.extraImports.isEmpty then return #[]
  let mut todo := q.profileImports.map String.toName
  let mut seen : NameHashSet := {}
  while h : 0 < todo.size do
    let n := todo.back
    todo := todo.pop
    if seen.contains n then continue
    if seen.size % 256 == 0 then checkCancelled
    seen := seen.insert n
    let some idx := env.getModuleIdx? n | continue
    for dep in env.header.moduleData[idx.toNat]!.imports do
      todo := todo.push dep.module
  return q.extraImports.filter (seen.contains ·.toName)

private def readability (q : Query) : RequestM (RequestTask Json) := do
  let doc ← readDoc
  let text := doc.meta.text
  mapTaskCostly doc.cmdSnaps.waitAll fun (snaps, err?) => do
    checkCancelled
    if let some err := err? then throw (RequestError.ofIoError err)
    let some last := snaps.getLast? | throw ⟨.invalidParams, "No Lean snapshot"⟩
    let env := last.env.setExporting false
    -- map₂ contains only this module's declarations, including private helpers.
    let locals := env.constants.map₂
    let roots := locals.foldl (fun a n _ => a.push n) #[]
    let mut screen ← checkDependencies env roots {}
    let mut signatures := #[]
    let mut proofs := #[]
    let mut findings := #[]
    let mut seen : NameSet := {}
    for snap in snaps do
      checkCancelled
      let d := snap.stx[1]
      let ordinary := snap.stx.isOfKind ``Parser.Command.declaration && d.isOfKind ``Parser.Command.theorem
      let result? := if ordinary then d[2][1].getRange? else none
      let mut facts : Facts := {}
      for tree in snap.cmdState.infoState.substituteLazy.get.trees do
        facts := tree.foldInfo (collect result?) facts
      if facts.admitted then screen := { screen with admitted := true }
      for (n, stx, saved) in facts.declarations do
        let some ci := locals.find? n | do
          screen ← checkDependencies (saved.setExporting false) #[n] screen true
          continue
        let .thmInfo thm := ci | continue
        if seen.contains n then continue
        seen := seen.insert n
        let name := n.toString
        signatures := signatures.push (toJson (name, thm.levelParams.map (·.toString), thm.type.hash)).compress
        unless ordinary do continue
        let some id := originalRange? d[1][0] | continue
        unless stx.getRange? == some id do continue
        let p := proof? text name d[3]
        if let some proof := p then proofs := proofs.push proof
        let issues ← runTermElabM snap do inspectTheorem text d thm facts p
        findings := findings ++ issues
    checkCancelled
    let reasons := if screen.admitted then screen.reasons.push "Admitted proof (sorryAx)" else screen.reasons
    return Json.mkObj [("unsafe", toJson reasons), ("signatures", toJson signatures),
      ("redundantImports", toJson (← redundantImports env q)),
      ("proofs", toJson proofs), ("findings", toJson findings)]

initialize registerLspRequestHandler "$/leanTools/readability" Query Json readability

end LeanTools.Readability
