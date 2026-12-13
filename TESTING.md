# Lean Tools — local acceptance record, 2026-12-12

**Recommended for supervised use in trusted projects, not blanket unattended access.** Keep `lean_*` actions behind explicit project-scoped rules. The five tools ran through OpenCode's actual `execute` path. These tests did not register the plugin globally.

## Installation and reproduction

Tested on Linux x86-64 with Node 26.13.1, Bubblewrap 0.13.1, OpenCode, `@opencode/client` and `@opencode/plugin` 2.5.1 and Effect 4.1.0. The [V2 package entrypoint](https://opencode.ai/docs/build/plugins) exports an [Effect plugin](https://opencode.ai/docs/build/plugins/effect) with scoped registrations, an event stream and interruptible [directory permission assertions](https://opencode.ai/docs/permissions).

| Component | Installed version / revision |
| --- | --- |
| Elan | 4.5.0 |
| Lean | 4.36.0, `611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9` |
| Lake | `5.0.0-src+611c117` |
| Mathlib | v4.36.0, `fc4f59e577feb1a4956671bc04ac18aaaf8cd842` |

From `.local/logs/provision.log`: toolchain ready at 356 s; all 9,117 cache files downloaded and decompressed by 446 s. No Mathlib source build. A separate plain `lean --stdin` with `import Mathlib` succeeded using the cached path. Initial checkout footprint was about 11.3 GiB, including the toolchain (3.1 GiB), Mathlib checkout and artifacts (7.3 GiB), download cache (458 MiB), helpers (237 MiB), npm cache (162 MiB) and dependencies (181 MiB).

Follow the [installation steps](README.md#install) through `npm test`. Provisioning stops if the prebuilt Mathlib cache is missing or incomplete; it does not build Mathlib from source. Reprovision if you move the checkout. After editing `lean/` or `scripts/guard.c`, rebuild with `bash scripts/helpers.sh` and check the verifier inputs with `sha256sum -c .local/helpers.sha256`.

Run the integration drivers sequentially so their resource measurements do not overlap:

```sh
TMPDIR="$PWD/.local" npm run native       # proof repair and three verified statements
TMPDIR="$PWD/.local" npm run bench        # cold starts and 120 warm edits
TMPDIR="$PWD/.local" npm run permissions  # approvals, cancellation and teardown
TMPDIR="$PWD/.local" npm run recovery     # pathological proofs and worker crashes
TMPDIR="$PWD/.local" npm run soak         # six sessions, four profiles and a module rebuild
```

`native` and `bench` use `opencode --standalone`. The other drivers use an authenticated loopback `opencode serve` and check for OpenCode 2.5.1. They use disposable HOME/XDG/project directories, not the user's service or permissions. The harness scripts only the model response on loopback and reads the `execute` result back from OpenCode session context. No external model or `radar-ai` code runs. Watchdogs stop a stuck harness; proof acceptance has no elapsed-time gate. The `.local/` logs, manifests and snapshots cited below belong to the original run and are not distributed with the repository.

## What the three proofs establish

The source citations below are relative to the separate `radar-ai` project, which was read only. The [solutions](test/formulas.ts) and [independent challenge statements](test/challenges.ts) are self-contained. Each case inspected an open goal, looked up a local theorem and a library lemma concurrently, verified the named statement, and rendered a receipt with Lean source and informal LaTeX. For the trace proof the driver first applied a quadratic-form hypothesis directly to the diagonal sum, checked the resulting error and goal, then used `Finset.sum_nonneg` from the broken revision to repair it.

| Theorem | `check` | `verify` | Unique declarations visited |
| --- | ---: | ---: | ---: |
| `radar_posterior_reduction` | 1,266 ms cold | 11,779 ms | 7,362 |
| `radar_normalized_trace_nonnegative` | 65 ms warm | 15,199 ms | 8,437 |
| `radar_power_loss_bound` | 148 ms warm | 14,992 ms | 8,263 |

1. **Covariance reduction.** For complex square matrices, `PJ = I` and `(J + G)Q = I` imply `P − Q = PGQ`. This does not assume commutation or invertibility of `G`. It does assume both inverse equations. See `range_doppler_psf/formulation.md:395–405` and `radar_sim/inference.py:65–81`.
2. **Default normalized trace.** If the real part of every quadratic form of `P − Q` is nonnegative, its mean real diagonal is nonnegative in positive dimension. This is the uniform case *before* clipping, not a derivation of the quadratic-form hypothesis from the first theorem. See `radar_sim/inference.py:101–117` and `range_doppler_psf/formulation.md:422–436`.
3. **Unit-weight power loss.** For two arrays of length `2m + 1` in `[0,1]` with a common unit origin, the total squared error is at most `2m`. No symmetry is needed for this bound. See `radar_sim/desired.py:107–135`. The second array's bounds are hypotheses, not a guarantee about a numerical solver.

All three returned `verified`. Both `leanchecker --silent --from-export` and `lean4lean --import` accepted each solution export. The only axioms reached in each were `Classical.choice`, `Quot.sound` and `propext`. Times above are the plugin's elapsed times for the successful submissions. `.local/logs/native-run-atwEbpEz.json` retains the results. The Lean receipt strings there are historical identifiers, not reusable credentials for a new session.

## Interactive latency

`test/latency.js` times the native `check` call from inside Code Mode, including dispatch but excluding model and OpenCode startup. Each profile starts a new worker, then checks sequential proof-body edits with the same imports. Cold means a new process, **not** a flushed filesystem cache. The project row uses a disposable project without a large library. The radar and Mathlib rows use the posterior theorem. Warm percentiles are nearest-rank over `.local/logs/bench-run-IWCQo4PM.json`; with these sample sizes p99 equals the maximum.

| Profile | Cold | Edits | Warm p50 | Warm p95 | Warm p99 / max |
| --- | ---: | ---: | ---: | ---: | ---: |
| `core` | 573 ms | 20 | 5 ms | 8 ms | 9 ms |
| `project` | 555 ms | 20 | 6 ms | 9 ms | 12 ms |
| `radar` | 1,390 ms | 40 | 37 ms | 44 ms | 45 ms |
| `mathlib` | 2,336 ms | 40 | 42 ms | 48 ms | 48 ms |

Every sequential warm p95 was below the proposed one-second target. Startup varied: the first Mathlib baseline took 11,782 ms. The earlier `battle-final.json` and `latency-final.json` describe the pre-stress implementation, not this build.

## Concurrent native run

`npm run soak` used one authenticated disposable V2 server with six simultaneous sessions. Three rounds mixed the four profiles, up to 16 branch requests in a burst, deliberately broken edits, delayed probes, fresh verification and rendering. The 190 distinct branch revisions reuse the same theorem name. The run also rejected a foreign receipt, rejected the stale project revision after rebuilding `Lab.Reward`, and found the new declaration through `Lab.Bellman` on recheck.

Two concurrent repair loops began with incorrect tactics. Both found the failing line, inspected the open goal, obtained a lemma, rechecked the edited proof, matched a separately configured challenge, ran both checkers and presented the receipt:

- `bellman_sweep_bound`: a one-sided uniform gap after `k` Bellman sweeps is bounded by the initial gap times the discount to the power `k`. The test compiled a four-module diamond (`Lab.Data`, `Lab.Reward`, `Lab.Dynamics`, `Lab.Bellman`). Verification took 11,003 ms.
- `td_update_error`: a convex temporal-difference update has an absolute error bounded by the weighted old error and bootstrap error bound. Verification took 13,514 ms.

**Observed latency in ms**, including native dispatch and queueing. `.local/logs/soak-s8.json` contains the 554 timed calls. The two repair loops contribute four checks without a warm flag, so warm/cold rows are a subset. The other four verified proofs are one small named obligation per profile. With only six observations, verification and presentation p95 and p99 are the maxima, not service guarantees.

| Operation | Calls | p50 | p95 | p99 | Max |
| --- | ---: | ---: | ---: | ---: | ---: |
| Check, all | 198 | 9 | 3,263 | 4,182 | 4,435 |
| Check, warm | 147 | 9 | 15 | 39 | 2,332 |
| Check, cold | 47 | 1,477 | 3,708 | 4,435 | 4,435 |
| Inspect | 192 | 3 | 1,382 | 5,699 | 5,740 |
| Exact search | 152 | 3 | 5 | 9 | 10 |
| Verify | 6 | 5,284 | 13,514 | 13,514 | 13,514 |
| Present | 6 | 2 | 3 | 3 | 3 |

Mixed check p95/p99 by profile: core 2,253/3,119 ms, project 1,498/2,837 ms, radar 2,329/3,705 ms, Mathlib 4,182/4,435 ms. Workloads differ from the sequential proof-body benchmark. Cold loads, contention and delayed inspections can take seconds. The preceding run (`soak-s7.json`, before the retirement fix) had warm p95/p99 of 45/1,486 ms. The difference between runs is not a controlled estimate of that fix.

Separately, a broken full-Mathlib `Finset` proof exposed the expected sum goal and hover type. Name search took 840 ms for two hits, type search for `Finset.sum LE.le` took 5,438 ms for 916 hits, and exact `Finset.sum_nonneg` took 6 ms for one hit. The repaired statement elaborated; it is not counted as an independently verified challenge.

**Resources.** `scripts/metrics.mjs` sampled the server tree via Linux `/proc`, checking parentage and tracking PID plus start time after reparenting. It saw 438 descendant identities. Sampling was nominally every 200 ms, PSS roughly every second and at explicit probes. Peaks are separate sample maxima. Short-lived processes can be missed, and up to five PSS readings in a sample were unavailable as processes exited.

| Quantity | Observed |
| --- | --- |
| Peak tree RSS / PSS | 36,974 / 10,854 MiB (36.1 / 10.6 GiB); RSS counts shared mappings repeatedly |
| Peak live Lean processes | 15; up to 7 LSP servers and 7 file workers |
| Peak descriptors | 273 tree-wide, 65 in the OpenCode server |
| Peak project snapshot and verification scratch | 7 directories, 98.66 MiB logical file size; excludes sandbox tmpfs and the installed cache |
| Server FDs | 38 ready, 25 after removal, 25/25/25/21 after four create/use/delete cycles, 21 after reload |
| After session removal and after reload | 0 Lean, helpers, guards, Bubblewrap children, zombies and scratch directories at both boundaries |

Four transient zombies were seen at the busiest sample. The harness also required disappearance of previously observed descendants after server exit. No unexpected `/proc` read errors were recorded. These are bounded workload observations, not proof of a leak-free indefinite run.

## Recovery and approvals

`npm run recovery` produced diagnostics for malformed syntax, recursive `simp`, typeclass recursion and a divergent tactic with a deterministic heartbeat limit. A 600-theorem burst elaborated in 642 ms. The driver observed a subprocess inside a tactic before interrupting `check` and `verify`. Interruption through observed cleanup took 104 and 149 ms respectively. After forced file-worker and server crashes, subsequent checks succeeded in 479 and 499 ms respectively. The healthy sibling kept its revision and warm worker (1 ms checks). The final audit passed and reloading during another live tactic left no owned Lean process, zombie or scratch directory. See `.local/logs/recovery-run-bqrvKQV4.json`.

`npm run permissions` used the actual [public client](https://opencode.ai/docs/build/client), not a simulated permission store. Three conflicting input selections failed without an approval. It exercised once, three simultaneous approvals, explicit rejection of a pending batch, interruption with three prompts pending while another session's request survived, and `always` reused in a new session. The saved list contained only the canonical directory; a literal `**` did not add a saved pattern, an ambiguous POSIX backslash was refused, and explicit deny remained effective. Archive, move, removal and reload with three pending approvals all released their state. See `.local/logs/permissions-run-YJ0gDW6x.json`. Selective cancellation within one session is separately tested at the executor boundary, not through the UI.

## Failures found and retested

- **Imported axiom omission.** The pinned release reproduced [Lean #15226](https://github.com/leanprover/lean4/issues/15226#issuecomment-7596955105). In the regression, `#print axioms S9` reports no axioms while its constructor reveals `illicit`. The independent graph walk finds `illicit` and rejects the solution. It does not depend on the [upstream fix](https://github.com/leanprover/lean4/pull/17141).
- **Admissions.** A source-token check missed generated admissions and confused some binders and quotations. The solution compiler now examines elaborated `example` types, bodies and auxiliaries. A second check at module end preserves a finding even under `#guard_msgs(drop all)`. A previously missed admission reached only through an imported theorem in an `example` now rejects too. Clean imported controls, harmless syntax quotations and local `sorryAx` binders pass. Tagged compiler diagnostics distinguish transient admissions from unrelated errors with the same wording.
- **Trust and substitution.** The separate export audit rejects private unused admissions, unexpected axioms, `native_decide`, missing or foreign targets, changed challenge statements and altered definitions behind unchanged statements. Altered and foreign-session receipts fail. The renderer identifies the submitted revision, environment, policy, export and whether a trusted challenge was matched.
- **Native decoding.** An intermediate top-level input union silently lost `rev` or `challenge` on OpenCode 2.5.1 despite correct raw call metadata. The observed result was a missing local declaration or an unchallenged `audited` result, not `verified`. A single object schema with runtime constraints now preserves the fields. The native test requires a `Scratch` hit and an `incomplete` unknown-challenge result with no receipt.
- **Latency and search.** The first mixed run lost all six transports. A separate diagnostic found expensive repeated heap statistics in the host; the plugin now captures the ceiling once and samples live heap usage. Search no longer injects `run_cmd` into the user's buffer. It reads the LSP's final snapshot, including declarations before an unfinished comment or `#exit`. On a broken Mathlib draft, the old name/type/exact lookups took 8,771/10,448/118 ms. These are diagnostic observations, not matched performance trials.
- **Isolation and retirement.** Revisions are immutable across overlapping leases. Tests include delayed UTF-16 probes, project snapshots, host-path isolation, rejection of nonregular entries, pressure during a fragmented frame, and cancellation while the queue is saturated. Eviction waits for cleanup. A closing idle worker now supplies the next cold slot before an unrelated warm worker is evicted.
- **Worker supervision.** Bubblewrap can keep protocol pipes open after a child loses them. The PID guard checks both descriptor identities, handles a thread outliving its leader, and reaps a normal exit before confirming a lost pipe. Small fixture budgets exercise private-memory and scratch exhaustion without filling the host. The guard samples at 50 ms; this is not a proof deadline.
- **Approvals and shutdown.** Promise-based permission assertions left stale prompts on interruption; issuing `reject` as cleanup could cancel unrelated approvals. The scoped Effect now withdraws the pending assertion itself. An explicit matching `location.shutdown` handler also stopped live tactics that outlasted a reload during early tests.

## Final checks and review

Retained test receipts, scoped to the original checkout (`$HOME/projects/lean-tools`). These are test-run evidence, not Lean proof receipts.

| Checks | Result | Receipt |
| --- | --- | --- |
| `npm run typecheck`, `npm test`, `npm run permissions`, `npm run recovery` | pass, 17/17 tests, approvals and recovery | `r_3a183cf2ba803e3d_bbb6c9a4b6e8c53c75430e69` |
| `npm run native`, `npm run bench` | pass, 3/3 verified radar proofs and 120 warm edits | `r_3a183cf2ba803e3d_4c5d58f18fdbcf6962f855db` |
| README example in native Code Mode | pass, `audited` without a challenge; both kernels, no holes, receipt rendered | `r_3a183cf2ba803e3d_550de50d37f3bf49b9539e47` |
| Cross-check raw `npm run soak` and benchmark results | pass, 554 timings, nearest-rank summaries and zero final counts | `r_3a183cf2ba803e3d_ee9ff388418e839a2a7f69fb` |

The soak ran separately in a bounded shell and exited successfully. Its raw result has SHA-256 `7d3475f6e2d6909090d2bf3c0c2a5bee7442bb9fc0b7f2558689206460cf45f2`. `sha256sum -c .local/logs/stress-s8.sha256` checks the final implementation, fixtures and results; `sha256sum -c .local/helpers.sha256` checks the verifier inputs. The earlier failing runs remain in `.local/logs/`, including `soak-first.err`, `soak-second.err` and `recovery-first.log`.

**Change review.** Fresh read-only reviewers assessed the code; integration commands and runtime evidence were lead-run. The pre-stress source snapshot is `.local/pre-stress-v1/`. The final non-Git snapshot is identified by the 44-entry `stress-s8.sha256` manifest (digest `cde978b34c6b99a72f4ae24a788c96145a5bc6081b755bd88e81333580daea76`).

| Review | Scope and result |
| --- | --- |
| Correctness | `lean/Admissions.lean`, `lean/Export.lean`, `src/verify.ts`, `lean/Search.lean`, `scripts/helpers.sh`, `src/lsp.ts`: tagged diagnostics and traversal of imports used only by examples fixed; snapshot lookup and receipt binding checked. |
| Concurrency | `src/capacity.ts`, `src/service.ts`, `src/lsp.ts`: cancellation during cleanup, blocked listeners, slot ownership and unnecessary sibling eviction fixed and rechecked. |
| Failure | `scripts/guard.c`, `src/sandbox.ts`, `src/transport.ts`: both protocol descriptors, leader exit, normal shutdown race, live memory headroom and stream failures checked. |
| OpenCode component | `src/server.ts`: checked against the V2 Effect and permissions contracts above, installed 2.5.1 declarations and real approval evidence. No outstanding finding. |

**Production wiring audit: pass.** A fresh read-only `tooling-worker` traced the configured plugin through the public API. Highest proven stage: **PERSISTED/EXPOSED**. No outstanding finding in this path.

| Stage | Evidence |
| --- | --- |
| Declared | `package.json:6–7,18–26`, `src/server.ts:32–66` — package entrypoint and five tool schemas |
| Loaded | `scripts/native.mjs:86–131`, `scripts/session.mjs:47–65` — real V2 package resolution in an isolated project |
| Wired | `src/server.ts:79–163`, `src/service.ts:42–87`, `src/lsp.ts:79–118,170–173`, `src/capacity.ts:39–50,73–85` — dispatch, shutdown and worker retirement |
| Enabled | `scripts/native.mjs:73–77`, `scripts/permissions.mjs:29–81` — real `allow`, `ask` and saved rules |
| Exercised | `test/battle.js:2–55`, `scripts/soak.mjs:78–174` — native discovery, calls and session churn |
| Outcome | Final native, recovery and soak logs above — verified statements, bound receipts, rejected bad input and clean teardown |
| Persisted/exposed | `scripts/native.mjs:184–198`, `scripts/session.mjs:68–81`, `scripts/permissions.mjs:67–81` — recorded tool results and reuse of a saved approval in another session, not model claims |

## Verification and trust boundaries

`check.ok` means interactive elaboration succeeded, not that a proof is complete. `verify` compiles the submission again in a fresh sandbox. It returns a receipt only for these two results:

- **`audited`**: All new exported declarations, including unused private helpers, are audit roots. A separate auditor walks their types, values (including opaque bodies), inductive families, constructors and recursor rules. Missing references fail the audit. Only `propext`, `Classical.choice` and `Quot.sound` are permitted axioms. Both `leanchecker --silent --from-export` and `lean4lean --import` must accept the same export.
- **`verified`**: The audit also matches a separately configured challenge. The plugin option `challenges` maps an ID to `{profile, imports?, code, targets}`. The caller supplies the ID, not the challenge body or targets. Lake's comparator checks theorem signatures and the definitions they depend on. The placeholders in [the challenge fixtures](test/challenges.ts) specify obligations, not proofs.

`present` renders the source and evidence for a receipt. Use `evidence.statements` for the kernel types; summaries and LaTeX are informal. Receipts bind the revision, environment, audit policy, target set, export digest and any challenge identity. They record a past result, not the current filesystem. Recheck after changing dependencies.

## Boundaries for registration

- The receipt certifies the checked export, not a source-to-binary provenance chain. The elaboration linter is supplemental; it does not attest arbitrary metaprogram behavior. Informal notation, numerical code and physical assumptions are outside the proof.
- Use owner-controlled challenge statements and imports. The installation and local toolchain must remain trusted. `project` uses compatible prebuilt modules, not arbitrary Lake builds. No dependency-security audit or cross-platform compatibility claim was made.
- Idle workers can be evicted; revisions and receipts remain in session memory until retirement. Long sessions can retain increasing amounts of source and evidence. The queue and sampled guard are not OS-wide CPU, process or memory limits. A nonterminating call retaining both pipes can require interruption.
- Lean runs without access to the host network or home. Host mounts are read-only and writable scratch is temporary. The PID guard samples anonymous memory and swap, not large shared library mappings.
- Approvals used the real server and public client, not visual TUI interaction. Each `lean_<operation>` checks the canonical project directory, not the proof text. OpenCode's default policy can allow new actions. Set explicit [V2 permission rules](https://opencode.ai/docs/permissions) for `lean_*`, using `ask` or `deny` outside trusted projects. The tests require no changes to global configuration, shell startup or default toolchains.
