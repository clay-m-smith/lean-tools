import Lean

open Lean Lsp Server RequestM

namespace LeanTools.Search

-- The watchdog normally indexes every .ilean in the search path for
-- workspace references. We only ask it to manage one document. The actual
-- worker loads this plugin separately and needs its full import path.
initialize do
  if (← IO.getEnv "LEAN_TOOLS_SINGLE_DOCUMENT") == some "1" then
    let args := (← IO.FS.readFile "/proc/self/cmdline").splitOn "\x00"
    if args[1]? == some "--server" then
      Lean.searchPathRef.set []

-- A request over the final snapshot, not a command appended to the user's
-- buffer. Queries never alter diagnostics or re-elaborate the document.
structure Query where
  textDocument : TextDocumentIdentifier
  query : String
  mode : String
  offset : Nat
  count : Nat
  deriving FromJson

instance : FileSource Query where
  fileSource p := p.textDocument.uri

private def matchingNames (env : Environment) (p : Query) : RequestM (Array (String × Name)) := do
  let mut names := #[]
  let query := p.query
  if p.mode == "exact" then
    if env.contains query.toName then names := #[(query,query.toName)]
  else
    let tokens := ((query.splitOn " ").filter (· != "")).map String.toName
    let needle := query.toLower
    let mut index := 0
    for (name, info) in env.constants do
      if index % 1024 == 0 then checkCancelled
      index := index + 1
      if name.isInternal || Lean.isPrivateName name then continue
      if p.mode == "name" then
        let key := name.toString
        if key.toLower.contains needle then names := names.push (key,name)
      else
        -- Short-circuit on the first missing constant. Avoid allocating
        -- the entire reference set for every declaration in Mathlib.
        if tokens.all (fun t => (info.type.find? fun
            | .const c _ | .proj c _ _ => c == t
            | _ => false).isSome) then names := names.push (name.toString,name)
    let rank := fun (s : String) =>
      if s == query then 0 else if s.startsWith query then 1 else 2
    names := names.qsort (fun (a,_) (b,_) => rank a < rank b || (rank a == rank b && a < b))
  return names

private def search (p : Query) : RequestM (RequestTask Json) := do
  let doc ← readDoc
  withWaitFindSnap doc (·.isAtEnd)
    (throw ⟨.invalidParams, "Search unavailable: no final Lean snapshot"⟩) fun snap => do
      let env := snap.env
      let names ← matchingNames env p
      checkCancelled
      runTermElabM snap do
        let mut hits := #[]
        for (key,n) in names.extract p.offset (p.offset + p.count) do
          let some info := env.find? n | continue
          let mod := (env.getModuleIdxFor? n).map (env.header.moduleNames[·.toNat]!) |>.getD `Scratch
          let desc ← Lean.findDocString? env n
          hits := hits.push (Json.mkObj [
            ("name", toJson key), ("type", toJson (← Meta.ppExpr info.type).pretty),
            ("module", toJson mod.toString), ("doc", toJson desc)])
        return Json.mkObj [("hits", toJson hits), ("total", toJson names.size)]

initialize registerLspRequestHandler "$/leanTools/search" Query Json search

end LeanTools.Search
