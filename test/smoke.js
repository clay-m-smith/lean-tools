const catalog = search({namespace: "lean"})
if (catalog.items.length !== 5) throw Error(JSON.stringify(catalog))
const result = await tools.lean.check({code:"theorem basic : True := by trivial"})
if (!result.ok) throw Error(JSON.stringify(result))
return {tools:catalog.items.map(t=>t.path), result}
