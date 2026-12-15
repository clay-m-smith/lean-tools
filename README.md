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

Provisioning installs Lean 4.36.0, downloads the matching Mathlib cache, and builds the helpers in `.local/` without changing your default toolchain.

To [load the plugin](https://opencode.ai/docs/build/plugins#load), add the checkout’s absolute path to `plugins` in your project’s `opencode.jsonc`, for example `"plugins": ["/absolute/path/to/lean-tools"]`.

See [TESTING.md](TESTING.md) for permissions, verification details, and benchmarks.

## T3 Code via local stdio MCP

After provisioning, launch the checkout directly with Node 24+ or its
`lean-tools-mcp` bin. Use a separate process per trusted session. This
example authorizes this checkout for audits. Replace both paths as needed.

```json
{
  "command": "/usr/bin/node",
  "args": ["/home/csmith/projects/lean-tools/src/mcp.ts"],
  "env": {
    "LEAN_MCP_PROJECT": "/home/csmith/projects/lean-tools",
    "LEAN_MCP_APPROVE": "1",
    "NODE_DISABLE_COMPILE_CACHE": "1"
  }
}
```

For global registration, replace `LEAN_MCP_PROJECT` with
`"LEAN_MCP_PROJECTS_ROOT": "/home/csmith/projects"`. Launch a new server
with its working directory set to the intended project for each session.
The physical working directory must be a strict descendant of the canonical
projects root. The root itself, filesystem root and symlink escapes are
refused. The server pins both directory identities. An explicit
`LEAN_MCP_PROJECT` always takes precedence, even when invalid. No client
argument or MCP roots notification can switch projects. Leave the global
challenge unset unless the same contract applies to every project.

The operator grants all eight tools for one canonical, existing project
directory at launch. Missing approval or root prevents startup. A directory
identity change invalidates the session. Keep the launch configuration,
installation and project inputs under trusted control. A client with shell
access to modify them can undermine these guarantees. OpenCode users should
keep the V2 plugin and its per-call permissions.

The server exposes `lean_check`, `lean_inspect`, `lean_search`, `lean_simplify`,
`lean_verify`, `lean_present`, `lean_export_bundle` and `lean_verify_bundle`.
Read `structuredContent.result` or parse the matching text response. Check
`isError` first. A completed call can report a rejected or incomplete proof.
Send JSON objects to `lean_verify_bundle` as `{bundle, original?}`. Only
bundles are portable. Receipts, revisions and workers belong to one process.

For owner verification, the operator can additionally set
`LEAN_MCP_CHALLENGE` to a JSON string such as
`{"id":"identity","targets":["identityN"],"code":"theorem identityN (n : Nat) : n = n := by sorry"}`.
This example specifies the statement to match. Supply a real proof as the
solution. Optional fields are `profile`, `imports` and `publish`. Publishing
allows the challenge source to travel with matching-context bundles.
Tool arguments cannot choose the challenge. Direct verification and inline
export use it automatically unless given targets or a comparison. Receipt
exports preserve the original evidence.

Only fresh verification or replay against a matching operator challenge
with both kernels can establish `verified`. An embedded challenge alone earns
at most `audited`. Presentation and receipt export describe prior evidence.
All results set `dischargesEmpiricalClaim` to false.

The adapter accepts 16 MiB per input line and up to eight concurrent calls.
Inspect up to 32 positions per call. Restart after 256 calls or 32 MiB of cumulative call input. Closing stdin
or terminating the process cancels active work. Keep each client connected
until it receives the responses it needs.
