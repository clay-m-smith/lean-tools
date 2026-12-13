import Lean
import LeanExport.Basic

open Lean

-- Called in a new process, never from the submitted file. Import kernel
-- declarations without running module initializers or elaborating new commands.
def main : IO Unit := do
  initSearchPath (← findSysroot)
  let env ← importModules #[{module := `Scratch}] {}
  let some idx := env.getModuleIdx? `Scratch | throw (IO.userError "Missing module")
  let decls := env.header.moduleData[idx.toNat]!.constants
  let roots := decls.map (·.name)
  let theorems := decls.filterMap fun ci => match ci with
    | .thmInfo th => some th.name
    | _ => none
  if decls.any (·.isUnsafe) then throw (IO.userError "Unsafe declarations unsupported")
  IO.eprintln (Json.mkObj [
    ("roots", toJson (roots.map (·.toString))),
    ("theorems", toJson (theorems.map (·.toString)))]).compress
  -- Include kernel primitives in both exports just as Lake comparator does.
  let primitives := [``Nat.add, ``Nat.sub, ``Nat.mul, ``Nat.pow, ``Nat.gcd, ``Nat.div,
    ``Nat.mod, ``Nat.beq, ``Nat.ble, ``Nat.land, ``Nat.lor, ``Nat.xor, ``Nat.shiftLeft,
    ``Nat.shiftRight, ``String.ofList, ``Char.ofNat, ``List, ``eagerReduce, ``Nat,
    ``String, ``String.mk, ``Char, ``optParam, ``autoParam, ``semiOutParam, ``outParam,
    ``Quot, ``Quot.mk, ``Quot.lift, ``Quot.ind, ``Quot.sound, ``Classical.choice, ``propext]
  LeanExport.dumpEnv env (some (roots.toList ++ primitives))
