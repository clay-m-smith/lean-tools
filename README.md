# Lean Tools

An [OpenCode V2 plugin](https://opencode.ai/docs/build/plugins/effect) for Lean 4. Check a proof, inspect goals, search Mathlib, simplify a draft, and share independently replayable JSON proof bundles.

## Code Mode

This example shortens a proof that a sum of squares is nonnegative, then replays the proof and its statement comparison.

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
const base = await tools.lean.export_bundle({receipt: original.receipt})
const bundle = await tools.lean.export_bundle({receipt: proof.receipt, original: base})
return await tools.lean.verify_bundle({bundle, original: base})
```

`simplify` proposes `by positivity` on a new revision. Matching the original yields `audited`; only a separately configured challenge can yield `verified`. Use `present({receipt: proof.receipt})` for the session-local rendering.

For a standalone proof, just call `tools.lean.export_bundle({code})`. Save the returned JSON in Git. In a fresh session, pass the parsed object to `tools.lean.verify_bundle({bundle})` — no receipt needed. A comparison additionally needs the original bundle to recheck the link. [Bundle contract and trust boundaries](TESTING.md#proof-bundles).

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

Provisioning installs Lean 4.36.0, downloads the matching Mathlib cache, and builds the helpers in `.local/` without changing your default toolchain. Native OpenCode uses a writable, absolute disk-backed `TMPDIR` for host scratch, otherwise the plugin checkout’s ignored `.local/scratch/` (0700). [Scratch and sandbox limits](TESTING.md#scratch-and-sandbox-limits).

To [load the plugin](https://opencode.ai/docs/build/plugins#load), add the checkout’s absolute path to `plugins` in your project’s `opencode.jsonc`, for example `"plugins": ["/absolute/path/to/lean-tools"]`.

See [TESTING.md](TESTING.md) for permissions, verification details, and benchmarks.
