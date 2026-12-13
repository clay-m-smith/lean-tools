# Lean Tools

An [OpenCode V2 plugin](https://opencode.ai/docs/build/plugins/effect) for Lean 4. Check a proof, inspect goals, search Mathlib, simplify a draft, and independently verify and present the result in Code Mode.

## Code Mode

This example shortens a proof that a sum of squares is nonnegative, then checks that the statement stayed the same.

```js
const c = await tools.lean.check({
  profile: "radar",
  code: `theorem energy (i q : ℝ) : 0 ≤ i^2 + q^2 := by
  exact add_nonneg (sq_nonneg _) (sq_nonneg _)`
})
if (!c.ok) return c.diagnostics
const [draft, original] = await Promise.all([
  tools.lean.simplify({rev: c.rev}),
  tools.lean.verify({rev: c.rev, targets: ["energy"]})
])
if (!original.receipt || !draft.candidate) return {draft, original}
const proof = await tools.lean.verify({rev: draft.candidate.rev, against: original.receipt})
if (!proof.receipt) return proof
return await tools.lean.present({receipt: proof.receipt, latex: "0 \\le i^2+q^2"})
```

`simplify` proposes `by positivity` on a new revision. Use `mode: "analyze"` for findings alone. Matching a receipt yields `audited`; only a separately configured challenge can yield `verified`. See [what counts as a match](TESTING.md#simplification-and-statement-matching).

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
