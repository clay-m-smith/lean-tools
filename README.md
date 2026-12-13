# Lean Tools

An [OpenCode V2 plugin](https://opencode.ai/docs/build/plugins/effect) for Lean 4. Check a proof as you write it, inspect goals, search Mathlib, and independently verify the result in Code Mode.

## Code Mode

This example proves that a sum of two real squares is nonnegative. It inspects the goal and looks up `sq_nonneg` in parallel on the same revision.

```js
const c = await tools.lean.check({
  profile: "radar",
  code: "theorem energy (i q : ℝ) : 0 ≤ i^2 + q^2 := by\n  positivity"
})
const [goals, related] = await Promise.all([
  tools.lean.inspect({rev: c.rev, at: [{line: 1, character: 2}]}),
  tools.lean.search({rev: c.rev, by: "exact", query: "sq_nonneg"})
])
if (!c.ok) return {diagnostics: c.diagnostics, goals, related}
const proof = await tools.lean.verify({rev: c.rev, targets: ["energy"]})
if (!proof.receipt) return proof
return await tools.lean.present({receipt: proof.receipt, latex: "0 \\le i^2+q^2"})
```

The result is `audited`. A `verified` result also requires a separately configured challenge.

## Install

On Linux x86-64, use Node.js 24+, OpenCode 2.5.1, Git, curl, a C compiler, and Bubblewrap (`/usr/bin/bwrap` with user namespaces enabled).

```sh
git clone https://github.com/clay-m-smith/lean-tools.git
cd lean-tools
npm ci --ignore-scripts --cache .local/npm
npm run provision
npm run typecheck
npm test
```

Provisioning installs Lean 4.36.0, downloads the matching Mathlib cache, and builds the helpers in `.local/` without changing your default toolchain.

To [load the plugin](https://opencode.ai/docs/build/plugins#load), add the checkout’s absolute path to `plugins` in your project’s `opencode.jsonc`, for example `"plugins": ["/absolute/path/to/lean-tools"]`.

See [TESTING.md](TESTING.md) for permissions, verification details, and benchmarks.
