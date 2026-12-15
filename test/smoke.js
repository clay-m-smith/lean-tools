const catalog = search({namespace: "lean"})
if (catalog.items.length !== 8 || !["simplify","export_bundle","verify_bundle"].every(name=>
  catalog.items.some(t=>t.path==="tools.lean."+name))) throw Error(JSON.stringify(catalog))
const result = await tools.lean.check({code:"theorem basic : True := by trivial"})
if (!result.ok) throw Error(JSON.stringify(result))
return {tools:catalog.items.map(t=>t.path), result}
