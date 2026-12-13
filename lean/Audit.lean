import Lean
import LeanExport.Parse
import Lake.Check.Compare
import Lake.Check.Util

open Lean Lake.Check

-- A single visited set, not a cache of partial per-node answers. Every
-- reached node is expanded once, including opaque values, inductive families
-- and constructor/recursor bodies. No use of exportedAxiomsExt.
def dependencies (e : LeanExport.ExportedEnv) (roots : Array Name) :
    Except String (Array Name × Nat) := do
  let mut seen : Std.HashSet Name := {}
  let mut todo := roots
  let mut axioms := #[]
  while h : 0 < todo.size do
    let n := todo.back
    todo := todo.pop
    if seen.contains n then continue
    seen := seen.insert n
    let some ci := e.constMap[n]? | throw s!"Incomplete export: {n}"
    if ci.isUnsafe || ci.isPartial then throw s!"Unsafe or partial dependency: {n}"
    if let .axiomInfo .. := ci then axioms := axioms.push n
    let refs : StateM (Array Name) Unit :=
      runForUsedConsts ci fun ref => modify (·.push ref)
    todo := (refs.run todo).2
  return (axioms, seen.size)

def parseExport (path : String) : IO LeanExport.ExportedEnv := do
  LeanExport.parseStream <| .ofHandle (← IO.FS.Handle.mk path .read)

-- Allow naming a repeated expression with a leading `let`, or applying an
-- explicit lambda. Never unfold constants, simplify a premise away or accept
-- evidence of an arbitrary iff between two already-provable statements.
private def expandLets (e : Expr) (args : Array Expr) : Expr :=
  match e with
  | .letE _ _ v b _ => expandLets b (args.push (v.instantiateRev args))
  | _ => e.instantiateRev args

-- Require an explicit bijection, never search for one that makes a changed
-- statement fit. Open both telescopes with the SAME distinct rigid variables.
-- In particular, the domains of subsequent hypotheses must match too.
private def align (ref sol : LeanExport.ExportedEnv) (n : Name)
    (perm : Option (Array Nat)) : Except String (LeanExport.ExportedEnv × Bool) := do
  let some (.thmInfo a) := ref.constMap[n]? | throw s!"Missing original theorem: {n}"
  let some (.thmInfo b) := sol.constMap[n]? | throw s!"Missing candidate theorem: {n}"
  if perm.isNone && a.type == b.type then return (ref, false)
  let order := perm.getD (Array.range a.type.getNumHeadForalls)
  unless order.qsort (· < ·) == Array.range a.type.getNumHeadForalls &&
         b.type.getNumHeadForalls == order.size do
    throw "Expected a permutation of every original binder"
  let mut domains := #[]
  let mut vars := #[]
  let mut t := a.type
  for i in [:order.size] do
    let .forallE _ d body _ := t | throw "Invalid original telescope"
    domains := domains.push (d.instantiateRev vars)
    vars := vars.push (mkFVar ⟨.num .anonymous i⟩)
    t := body
  let mut args := #[]
  let mut u := b.type
  for i in order do
    let .forallE _ d body _ := u | throw "Invalid candidate telescope"
    unless d.instantiateRev args == domains[i]! do
      throw s!"Mismatched domain for original binder {i} of {n}"
    args := args.push vars[i]!
    u := body
  let lhs := t.instantiateRev vars
  let rhs := u.instantiateRev args
  let reduced := lhs != rhs
  if reduced then
    -- Keep the intermediate forms: after ζ one side may already match the
    -- other side's β result, even if it too still has a head redex.
    let left := expandLets t vars
    let right := expandLets u args
    let forms := #[rhs, right, right.headBeta]
    unless #[lhs, left, left.headBeta].any forms.contains do
      throw s!"Conclusion does not match: {n}"
  -- Only the type was aligned. Lake must still compare name, universe
  -- parameters and the full recursive closure of the same type constants.
  return ({ ref with constMap := ref.constMap.insert n (.thmInfo { a with type := b.type }) }, reduced)

private def compareStatements (ref sol : LeanExport.ExportedEnv) (targets : Array Name)
    (receipt : Bool) (order : Option (Array Nat)) : Except String (Array String) := do
  let mut primitive := #[``Nat.add, ``Nat.sub, ``Nat.mul, ``Nat.pow, ``Nat.gcd, ``Nat.div,
    ``Nat.mod, ``Nat.beq, ``Nat.ble, ``Nat.land, ``Nat.lor, ``Nat.xor, ``Nat.shiftLeft,
    ``Nat.shiftRight, ``String.ofList, ``Char.ofNat, ``List, ``eagerReduce, ``Nat,
    ``String, ``String.mk, ``Char, ``optParam, ``autoParam, ``semiOutParam, ``outParam]
  if order.isSome && (!receipt || targets.size != 1) then
    throw "A binder permutation requires exactly one original target"
  let mut aligned := ref
  let mut reduced := #[]
  -- Owner challenges always use the unmodified Lake comparison.
  if receipt then
    for n in targets do
      let (next, changed) ← align aligned sol n order
      aligned := next
      if changed then
        reduced := reduced.push n.toString
        -- Compare both closures even if reduction erases a constant reference.
        primitive := primitive ++ ref.constMap[n]!.type.getUsedConstants
  compareAt aligned sol (targets ++ #[``propext, ``Classical.choice, ``Quot.sound]) #[] primitive
  return reduced

def main : IO Unit := do
  let spec ← IO.ofExcept <| Json.parse (← IO.FS.readFile "audit.json")
  let strings (key : String) : IO (Array String) :=
    IO.ofExcept <| spec.getObjValAs? (Array String) key
  let solution ← parseExport "solution.ndjson"
  let index := solution.constOrder.foldl
    (fun (m : Std.HashMap String Name) n => m.insert n.toString n) {}
  if index.size != solution.constOrder.size then throw (IO.userError "Duplicate printed name in export")
  let resolve : String → IO Name := fun (s : String) => do
    let some n := index[s]? | throw (IO.userError s!"Unresolved root {s}")
    pure n
  let roots ← (← strings "roots").mapM resolve
  let targets ← (← strings "targets").mapM resolve
  let mut statements := #[]
  for t in targets do
    let some (ConstantInfo.thmInfo info) := solution.constMap[t]?
      | throw (IO.userError s!"Not a theorem: {t}")
    unless roots.contains t do throw (IO.userError s!"Not submitted: {t}")
    statements := statements.push <| Json.mkObj [
      ("name", toJson t.toString), ("type", toJson (toString info.type))]
  let (axioms, visited) ← IO.ofExcept <| dependencies solution roots
  let forbidden := axioms.filter fun n => ![``propext, ``Classical.choice, ``Quot.sound].contains n
  let mut mismatch := ""
  let mut matched := false
  let mut reduced := #[]
  if ← IO.ofExcept (spec.getObjValAs? Bool "reference") then
    let order ← IO.ofExcept (spec.getObjValAs? (Option (Array Nat)) "order")
    let receipt ← IO.ofExcept (spec.getObjValAs? Bool "receipt")
    let challenge ← parseExport "challenge.ndjson"
    match compareStatements challenge solution targets receipt order with
    | .ok names =>
      matched := true
      reduced := names
    | .error e => mismatch := e
  IO.println (Json.mkObj [("axioms", toJson (axioms.map (·.toString))), ("statements", toJson statements),
    ("forbidden", toJson (forbidden.map (·.toString))),
    ("visited", toJson visited), ("matched", toJson matched), ("reduced", toJson reduced),
    ("mismatch", toJson mismatch)]).compress
