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
    if ci.isUnsafe then throw s!"Unsafe dependency: {n}"
    if let .axiomInfo .. := ci then axioms := axioms.push n
    let refs : StateM (Array Name) Unit :=
      runForUsedConsts ci fun ref => modify (·.push ref)
    todo := (refs.run todo).2
  return (axioms, seen.size)

def parseExport (path : String) : IO LeanExport.ExportedEnv := do
  LeanExport.parseStream <| .ofHandle (← IO.FS.Handle.mk path .read)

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
  if ← System.FilePath.pathExists "challenge.ndjson" then
    let challenge ← parseExport "challenge.ndjson"
    let primitive := #[``Nat.add, ``Nat.sub, ``Nat.mul, ``Nat.pow, ``Nat.gcd, ``Nat.div,
      ``Nat.mod, ``Nat.beq, ``Nat.ble, ``Nat.land, ``Nat.lor, ``Nat.xor, ``Nat.shiftLeft,
      ``Nat.shiftRight, ``String.ofList, ``Char.ofNat, ``List, ``eagerReduce, ``Nat,
      ``String, ``String.mk, ``Char, ``optParam, ``autoParam, ``semiOutParam, ``outParam]
    if let .error e := compareAt challenge solution
        (targets ++ #[``propext, ``Classical.choice, ``Quot.sound]) #[] primitive then
      mismatch := e
  IO.println (Json.mkObj [("axioms", toJson (axioms.map (·.toString))), ("statements", toJson statements),
    ("forbidden", toJson (forbidden.map (·.toString))),
    ("visited", toJson visited), ("mismatch", toJson mismatch)]).compress
