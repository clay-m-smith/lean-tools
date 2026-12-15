import Lean
import LeanExport.Parse
import Lake.Check.Compare
import Lake.Check.Util

open Lean Lake.Check

private def parseExport (path : String) : IO LeanExport.ExportedEnv := do
  LeanExport.parseStream <| .ofHandle (← IO.FS.Handle.mk path .read)

private def theoremType (env : LeanExport.ExportedEnv) (s : String) : IO Expr := do
  let #[n] := env.constOrder.filter (fun n => n.toString == s)
    | throw (IO.userError s!"Missing or ambiguous name: {s}")
  let some (.thmInfo th) := env.constMap[n]? | throw (IO.userError s!"Not a theorem: {s}")
  unless th.levelParams.isEmpty do throw (IO.userError s!"Polymorphic theorem: {s}")
  return th.type

-- A local abbreviation or an applied lambda can hide further premises.
-- Expose only head β/ζ redexes, never unfold definitions. instantiate1
-- preserves references to binders already retained in the telescope.
private partial def continuation (t : Expr) (depth : Nat) : Except String Expr := do
  match t.getAppFn with
  | .letE _ _ v body _ =>
    return ← continuation (mkAppN (body.instantiate1 v) t.getAppArgs) depth
  | .mdata _ e => return ← continuation (mkAppN e t.getAppArgs) depth
  | .lam .. => if t.isApp then return ← continuation t.headBeta depth
  | _ => pure ()
  match t with
  | .forallE n d b bi => return .forallE n d (← continuation b (depth + 1)) bi
  | _ =>
    if depth == 0 then throw "Empty target telescope"
    return .bvar depth

def main : IO Unit := do
  let spec ← IO.ofExcept <| Json.parse (← IO.FS.readFile "witness.json")
  let proof ← parseExport "proof.ndjson"
  let witness ← parseExport "witness.ndjson"
  let target ← theoremType proof (← IO.ofExcept (spec.getObjValAs? String "target"))
  let actual ← theoremType witness (← IO.ofExcept (spec.getObjValAs? String "witness"))
  let k ← IO.ofExcept (continuation target 0)
  let expected : Expr := .forallE `Q (.sort .zero) (.forallE `k k (.bvar 1) .default) .default
  unless actual == expected do throw (IO.userError "Witness statement does not match")
  let primitive := #[``Nat.add, ``Nat.sub, ``Nat.mul, ``Nat.pow, ``Nat.gcd, ``Nat.div,
    ``Nat.mod, ``Nat.beq, ``Nat.ble, ``Nat.land, ``Nat.lor, ``Nat.xor, ``Nat.shiftLeft,
    ``Nat.shiftRight, ``String.ofList, ``Char.ofNat, ``List, ``eagerReduce, ``Nat,
    ``String, ``String.mk, ``Char, ``optParam, ``autoParam, ``semiOutParam, ``outParam]
  IO.ofExcept <| compareAt proof witness #[``propext, ``Classical.choice, ``Quot.sound] #[]
    (primitive ++ k.getUsedConstants)
  IO.println "ok"
