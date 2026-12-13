const catalog = search({namespace: "lean"})
if (catalog.items.length !== 6 || !catalog.items.some(t=>t.path==="tools.lean.simplify")) throw Error(JSON.stringify(catalog))
const result = await tools.lean.check({code:"theorem basic : True := by trivial"})
if (!result.ok) throw Error(JSON.stringify(result))
return {tools:catalog.items.map(t=>t.path), result}
