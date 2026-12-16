# Lean Tools — local acceptance records

**Recommended for supervised use in trusted projects, not blanket unattended access.** Keep `lean_*` actions, including `lean_export_bundle` and `lean_verify_bundle`, behind explicit project-scoped rules. The integration tests use OpenCode's actual `execute` path without registering the plugin globally.

## Installation and reproduction

Tested on Linux x86-64 with Node 26.15.0 (26.13.1 for the December 12 baseline), Bubblewrap 0.13.1, OpenCode, `@opencode/client` and `@opencode/plugin` 2.5.1 and Effect 4.1.0. The [V2 package entrypoint](https://opencode.ai/docs/build/plugins) exports an [Effect plugin](https://opencode.ai/docs/build/plugins/effect) with scoped registrations, an event stream and interruptible [directory permission assertions](https://opencode.ai/docs/permissions).

| Component | Installed version / revision |
| --- | --- |
| Elan | 4.5.0 |
| Lean | 4.36.0, `611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9` |
| Lake | `5.0.0-src+611c117` |
| Mathlib | v4.36.0, `fc4f59e577feb1a4956671bc04ac18aaaf8cd842` |

From `.local/logs/provision.log`: toolchain ready at 356 s; all 9,117 cache files downloaded and decompressed by 446 s. No Mathlib source build. A separate plain `lean --stdin` with `import Mathlib` succeeded using the cached path. Initial checkout footprint was about 11.3 GiB, including the toolchain (3.1 GiB), Mathlib checkout and artifacts (7.3 GiB), download cache (458 MiB), helpers (237 MiB), npm cache (162 MiB) and dependencies (181 MiB).

Follow the [installation steps](README.md#install) through `npm test`. Provisioning stops if the prebuilt Mathlib cache is missing or incomplete; it does not build Mathlib from source. Reprovision if you move the installation. After editing compiled helpers or `scripts/guard.c`, rebuild with `bash scripts/helpers.sh` and check the verifier inputs with `sha256sum -c .local/helpers.sha256`. The script also builds `Search.so` and `Readability.so`; they're interactive helpers, not part of the trusted verifier. `Witness.lean` runs from the exact source bytes included in the policy digest; no helper rebuild is needed for it.

Run the integration drivers sequentially so their resource measurements do not overlap:

```sh
npm run native       # radar, noisy drafts, comparisons and controls
npm run bench        # cold starts; 120 each of edits, analyses and cleanups
npm run permissions  # approvals, cancellation and teardown
npm run recovery     # pathological proofs and worker crashes
npm run soak         # six sessions, four profiles and a module rebuild
```

`native` and `bench` use `opencode --standalone`. The other drivers use an authenticated loopback `opencode serve` and check for OpenCode 2.5.1. They use disposable HOME/XDG/project directories, not the user's service or permissions. The harness scripts only the model response on loopback and reads the `execute` result back from OpenCode session context. These five drivers need neither an external model nor the `radar-ai` checkout. Watchdogs stop a stuck harness; proof acceptance has no elapsed-time gate. Older records under `accepted/` or `binding/` refer to `.local/logs/simplify-v1/`, not the bundle run.

## Scratch and sandbox limits

**Host scratch stays on disk.** Native OpenCode, builds and tests use [the same selector](src/scratch.ts). An absolute, writable `TMPDIR` on disk wins. A missing, relative, inaccessible, tmpfs or ramfs location falls back to the plugin checkout’s `.local/scratch/` (owner only, 0700), not the caller’s project or host `/tmp`. An unsafe fallback fails closed. The plugin does not change OpenCode’s environment. Each audit, witness, library snapshot, build and fixture gets a private child directory. Normal completion, exceptions and cancellation release owned intermediates. A hard kill of the **host** can bypass cleanup; never sweep another session’s directories. Keep evidence separately under `.local/logs/`. Git ignores both locations via `.local/`.

**Sandbox memory is separate.** Bubblewrap never mounts the host’s `/tmp` into Lean. A fresh compiler needs a temporary module filename and a rename. It writes in its own size-limited `/tmp` and streams the artifact to the host; it has no writable host directory. Native verifier processes get two writable memory mounts (`/tmp`, `/dev/shm`) and a read-only `/work`. Interactive workers mount all three read-only. These private mounts disappear with the sandbox, including on crash and interruption.

**The upper bound is substantial, not preallocated.** [Capacity](src/capacity.ts) gives one loaded plugin instance `N = max(2, min(available CPUs, floor(initial available bytes / 4 GiB)))` slots. Each [mount](src/sandbox.ts) gets `floor(min(initial, current available bytes) / (12 × N))` bytes, rounded up to a page. The two writable mounts together can therefore use about **one sixth of initial available memory** across all native slots. A low-level test without a work directory can have three writable mounts (one quarter); native verifications always supply `/work`. These are file-data ceilings, not limits on total process memory or on multiple plugin instances combined.

On this 62.57 GiB host with all 32 CPUs available and 4 KiB pages, at most 15 slots are possible. At that maximum the ceiling is about 356 MiB per mount, 712 MiB per verifier and 10.43 GiB per plugin instance. Fewer available CPUs can increase individual ceilings without increasing the total. **These figures are capacity, not consumption.** Mount namespace IDs disappeared after success, forced child crash and cancellation. No production limit was changed.

## Interactive memory — 2026-12-16 UTC

Lean 4.36’s watchdog normally reads every `.ilean` to support workspace references. The plugin opens one `Scratch.lean` and never requests workspace navigation. [Search.lean](lean/Search.lean) skips this index only in the marked `--server` process. The separate `--worker` keeps its full import path; local and library search still use its final elaboration snapshot. The watchdog still handles restarts. Compilation, dependency audits and both proof kernels use separate sandboxes. **Rebuild the helpers** (`bash scripts/helpers.sh`) when updating an existing installation, then reload the plugin and use a fresh session. Already running workers do not acquire the change.

These measurements are from disposable native OpenCode 2.5.1 servers loaded from the checkout, not the regular service. Baseline `4457050` versus the rebuilt interactive helper. Values are median [min, max] over three matched fresh sessions per fixed fixture, or three pairs of concurrent sessions. The sequence was check, warm edit, inspect, search, simplify, verify, present, export and replay. The 512-theorem input used check, verification, presentation and the two bundle calls only. The monitor included OpenCode, the guard, Lean and both checkers; it excluded the benchmark driver.

| Fixture | Idle watchdog anonymous MiB, before → after | Idle application PSS MiB, before → after | End-to-end ms, before → after |
| --- | --- | --- | --- |
| Core | 266 [266, 266] → 16 [16, 17] | 2,172 [2,164, 2,176] → 1,946 [1,921, 1,946] | 4,509 [4,097, 4,559] → 4,275 [4,148, 4,624] |
| Mathlib | 267 [267, 267] → 15 [15, 16] | 7,550 [7,550, 7,554] → 7,304 [7,302, 7,319] | 25,352 [24,836, 25,691] → 25,753 [24,027, 26,262] |
| 512 theorems | 275 [274, 276] → 20 [20, 22] | 2,236 [2,232, 2,238] → 1,979 [1,974, 2,004] | 5,444 [5,407, 6,352] → 6,013 [5,374, 6,250] |
| Two core sessions | 532 [532, 532] → 32 [32, 32] | 2,560 [2,538, 2,587] → 2,047 [2,045, 2,081] | 6,085 [5,880, 7,005] → 5,920 [5,720, 7,469] |

The idle sample followed a 250 ms pause after the last measurement, before closing the session. The two-session case counts both watchdogs together. PSS apportions shared pages: two core workers shared over 1 GiB of `.olean` pages each. The isolated compiler’s largest observed output module was 237,480 bytes (232 KiB of allocated pages), not gigabytes. A loaded server with one unused session showed a 37 [29, 46] MiB PSS difference from the plugin-disabled control, **not** a per-document charge.

The 512-theorem median was 10% slower, though two of three pairs were faster. A five-pair warm control found the same median Mathlib check time (15 ms). The table uses `S1-*` and `CP1-*`, not the earlier serial timings that overlapped other CPU work or the CPU-throttled concurrent baseline. Proof and canonical bundle digests matched. The matched runs used four CPUs, zero swap and a 14 GiB benchmark-only safety guard, with no guard events. Local records: `.local/logs/lean-hill-20261216/`.

**Sizing, not a guarantee.** Three full-import Mathlib sessions in `R1/log` peaked at about 330 MiB anonymous for the interactive sandbox and 481 MiB for the largest verification stage. The application’s file-backed PSS peaked near 7.05 GiB, mostly common library pages. One simultaneous worker/compiler sample summed to 14.0 GiB RSS but only 7.4 GiB PSS. With the same imports and a single plugin instance, counting the file pages once, 15 × 481 MiB for sandbox-private data and 404 MiB of host anonymous memory gives roughly 14.5 GiB. This is a projection from observed tasks, not a stress test or a bound on arbitrary proofs, unrelated library trees or multiple servers. No production limits changed.

### Verifier memory

`hashFile` reuses one read buffer per open file. It still reads every byte on each policy, export or project-file check. It does not cache a digest or change the proof policy. In five alternating pairs of fresh OpenCode servers running `verify` → `export_bundle` → `verify_bundle`, sampled **host process** private peak was 422 [408, 431] → 316 [316, 318] MiB. PSS-time fell from 1,324 [1,321, 1,334] to 1,152 [1,140, 1,188] MiB·s. Elapsed time was 3.70 [3.68, 3.74] → 3.59 [3.57, 3.71] s. Policy, export and bundle hashes matched in all ten runs.

This is not a machine-wide peak guarantee. In the wider two-session control, median host private peak fell 468 → 343 MiB, but sample timing and overlapping exporters affected the whole process tree: median private peak rose 1,661 → 1,790 MiB while private memory-time fell 6,803 → 5,844 MiB·s. Local records: `C2-*` and `B2-*` under the same evidence directory. The two optimizations were measured separately against `4457050`; their savings should not be added.

## Native OpenCode restoration — 2026-12-16 UTC

The package entrypoints, lockfile and eight tool definitions match `6bf3d5c`. In addition to disk-backed host scratch, the verifier keeps two protections: failed private challenge builds do not quote the owner’s code, and a helper policy change during kernel execution invalidates the result before receipt issuance. An embedded public statement retains its build diagnostics but cannot confer owner trust.

`npm run typecheck`, `npm test` (49 original cases plus two new regressions, **51/51**) and `npm run permissions` (23 invalid calls rejected before prompting) passed. The test processes ran in isolated PID and mount namespaces with the host’s `/tmp` hidden by an empty, read-only directory. The only writable host test area was a private Btrfs child under `.local/scratch/`. No machine-wide free-space delta is assumed to belong to the tests.

Three real OpenCode 2.5.1 server runs used the offline scripted provider. Each ran `check` → `verify` → `export_bundle`, removed the session, then ran `verify_bundle` on the JSON in a new session. All three matched the owner challenge, both kernels and export digest. With `TMPDIR` unset, the core proof and witness used the fallback. With a tmpfs `TMPDIR`, the project run used the fallback for audits and 13 library snapshots. Mathlib honored an explicit disk directory. No owned processes, zombies or test scratch remained. A separate offline installer and helper build exercised a `noexec` scratch mount, an interrupted publication copy and failure cleanup without replacing the live installation.

Local evidence: `.local/logs/native-restore.xTvepBol/` (`inputs2.sha256`, `suite2.*`, `unset3.*`, `ram3.*`, `explicit3.*`, `mounts2.*`, `permissions.*`, `bootstrap2.*`). These are local checks only. The consumer integration below is the historical December 13 run, not a rerun on the restored tree.

## Proof bundles

The proof bundle implementation, tests and documentation were committed as `6bf3d5c317f9903b60b36205008c7dd6ee33b0fc`. The December 13 results below describe that work, not a new run against the current consumer repositories.

The two new Code Mode tools exchange **objects**, not paths. The caller persists the result with an authorized file tool or application, e.g. `JSON.stringify(bundle, null, 2) + "\n"` in a Git-tracked file. Parse that file before replay. Neither tool follows a path in a bundle, runs Lake, downloads dependencies or commits anything.

| Call | Meaning |
| --- | --- |
| `export_bundle({code, profile?, imports?, targets?, challenge?})` | Fresh private audit and direct `lean-bundle/v1` object. Choose at most one of `targets` and owner `challenge`. If neither is provided, audit all submitted theorems. |
| `export_bundle({rev, targets?, challenge?})` | Same audit using a session revision. Do not repeat `code`, `profile` or `imports`. |
| `export_bundle({receipt, original?})` | Package a genuine success from this open session. A compared receipt requires the **original bundle**, not a caller-supplied hash. |
| `verify_bundle({bundle, original?})` | Validate the document and replay in new sandboxes. Success returns `{status, bundleSha256, exportHash, targets, kernels, axioms, visited, challenge, comparison, witness}`. Failure throws. No live receipt is read or returned. |

All three export forms also accept `analyze: true` and `witness`. Analysis runs `simplify` in analyze-only mode on the submitted source. Ranges exclude injected imports and use zero-based UTF-16 coordinates. `simplifiedFromExportHash` records a checked comparison when the session saw that exact original → candidate simplification. These annotations are hashed, **not** proof claims or rederived by replay. A failed inline audit may instead produce an `incomplete` or `rejected` document, including partial diagnostics, empty/duplicate targets or a null policy hash. Such documents are never positive replay results.

**What is bound.** `source.code` is the submitted source body, including its line endings; `codeSha256` hashes its exact UTF-8 bytes. `normalizedRev` hashes the complete compiler input (effective import prefix, body with CRLF normalized to LF, final newline). `environmentId` hashes the canonical Lean pin, Mathlib commit (`none` for core), profile, effective imports and, when present, the ordered relative paths and SHA-256s of the admitted project library files. Host-local freshness stamps are still used to detect changes during a call, never serialized as portable identities. Recreate the same pinned installation and project inputs at the destination; the JSON does not redistribute libraries or binaries. Replay requires the same checked helper/guard/kernel policy.

`bundleSha256` is SHA-256 of compact UTF-8 JSON with recursively sorted object keys, preserving arrays, **excluding only** top-level `createdAt`, `originSessionReceipt`, `bundleSha256`, and `evidence.receipt`. Both optional receipt fields are omitted on export and ignored for authority on replay. This is a content digest, not a signature: pin the Git revision or a digest from a trusted channel to establish *which* document was intended. A fully rewritten, rehashed, valid new proof is not evidence of authorship. `bind.ts`'s `expectedBundleSha256` instead pins the **whole file**, including whitespace.

**What is rechecked.** Replay starts with no session state. It runs the source through the same `Admissions.so`, independent exported-constant traversal (including the imported-dependency `lean4#15226` regression), `leanchecker --silent --from-export` and `lean4lean --import` gates as `verify`. The export hash, targets, roots, statements, axioms, diagnostics, visited count and kernel results must match, not just the envelope hash. After the last proof or witness check, replay checks the helper policy again and checks every participating environment for changes. Unstable builds/diagnostics fail closed. The assurance is about exported declarations, not arbitrary metaprograms, measurements or the correspondence of a model to reality.

- **Challenge.** The portable digest binds ID, ordered targets, challenge code hash and challenge environment ID. A matching owner-configured challenge yields `verified` / `trusted`. Only the owner may opt in to `publish: true` in the challenge configuration; the code is embedded only for identical import contexts. Without a configured owner, a published challenge is compared independently but returns `audited` / `embedded`, never owner verification. Missing private code without an owner or a conflicting local contract fails. No challenge gives `audited` / `null`.
- **Comparison.** v1 carries `originalExportHash` and `originalBundleSha256`, not the original proof body. A single candidate JSON replays its own audit and explicitly reports `comparison: "not-replayed"`. Pass `original` to replay the immediate original proof, check both hashes, reproduce the original export and redo the full comparison including binder order and reductions (`"matched"`). No transitive lineage or owner status is inherited. For no link, `comparison` is `null`.
- **Non-vacuity.** Omitted `witness` means `unchecked`; `"not-applicable"` is a caller annotation, not a verified conclusion. To earn `verified`, supply `{theoremName, witnessCode}` naming a **separate** theorem under the same imports. For one monomorphic target with nonempty leading binders, prove `∀ Q : Prop, (∀ <all binders including premises>, Q) → Q`. This encodes joint existence: the continuation receives a single consistent assignment and every required proof. No inference about hidden premises in definitions or an empirical population is made.

```js
const bundle = await tools.lean.export_bundle({
  code: "theorem demo (n : Nat) (h : n = 0) : n = 0 := h",
  witness: {
    theoremName: "instanceZero",
    witnessCode: "theorem instanceZero (Q : Prop) (k : ∀ n : Nat, n = 0 → Q) : Q := k 0 rfl"
  }
})
return await tools.lean.verify_bundle({bundle})
```

The witness gets its own compilation, admission scan, exported-graph audit and both kernel checks on export and replay. A separate project-free sandbox runs [Witness.lean](lean/Witness.lean) over the exact checked export bytes, comparing the witness type against the target's dependent telescope and the recursive definitions of its constants. It looks through leading `let` and applied-lambda redexes so they cannot hide another premise. An unrelated `True`, a dropped premise, a changed predicate with the same name, `sorry` or a substituted witness hash cannot earn this result. A narrower `allowedAxioms` restriction also applies to the witness.

### Adversarial and lifecycle controls

- [Contract tests](test/bundle-schema.test.ts) cover closed objects, Unicode module and path rules, canonical exclusions, failure-state flexibility, mutually exclusive references, safe coordinates and conditional success fields. The live cross-language check additionally compares schema decisions and canonical digests against `rf_kit` on real and mutated data.
- [Replay tests](test/bundle.test.ts) forge the envelope **again after mutation**, including replacement source with a transient admission, altered challenge identity, statements, roots, export hash, visited count, diagnostics, axiom list and toolchain. Identical project library bytes work after relocation; changed inputs do not. A project dependency added during the final witness check invalidates even a core proof with a project-profile challenge. The [import-cycle fixture](test/service.test.ts) also requires replay to name the disallowed axiom missed by `#print axioms`.
- [Witness tests](test/bundle-witness.test.ts) use independently checked replacement exports, impossible premises behind β/ζ redexes, changed definitions, a false witness hash on a comparison original, and a policy narrowed below the witness dependencies. The checker must reject these without mistaking ordinary elaboration or an unrelated theorem for joint satisfiability.
- `permissions` tests both new V2 actions, including malformed requests that must not prompt. `recovery` first runs a four-way pathological edit burst; that burst can evict idle documents on hosts with fewer than four slots. It establishes the healthy sibling **after** the burst, then requires uninterrupted warm revision reuse before and during each fault and after forced crashes. `soak` includes native export/replay on all four profiles. Scratch monitoring follows the actual private `TMPDIR`, including `audit-witness-*`.

### Live three-way check

This optional driver needs read access to the named source and two other local projects. Supply a **new** directory under this checkout’s disk-backed `.local/logs/`, outside the consumer repositories. It starts three separate private OpenCode servers, terminates each before the next, writes and rereads the JSON, and runs the consumers without changing their checkouts.

```sh
node scripts/interop.mjs "$RADAR_AI/air_mover/stage_b/Bayes.lean" \
  "$RESEARCH_FACTORY" "$OPENCODE_TOOLING/src/epistemic/bind.ts" "$NEW_OUTPUT_DIRECTORY"
```

The script submits the full file, targets `StageB.change` against a separately supplied statement, and proves the premises jointly at `p = l = 0`. It checks receipt-free replay both without and with the owner contract. `rf_kit.commit.validate_lean_bundle_doc` applies the actual `schemas/lean-bundle.v1.json` and semantic checks. `verifyEpistemicBindings` invokes the live private `verifyFormalBundle` with the correct whole-file and export hashes. A separate byte-count measurement is the only empirical artifact; the proof does not discharge it. The negative control uses the bundle as `artifactPath` and requires `FORMAL_BUNDLE_AS_EMPIRICAL_ARTIFACT`.

| Boundary | What a pass means | What it does not mean |
| --- | --- | --- |
| Lean Tools | For real `p,l` with `0 ≤ p < 1` and `0 ≤ l`, `post p l − p = p(1−p)(l−1)/(1−p+p·l)`, where `post p l = p·l/(1−p+p·l)`. Both kernels accept the export, and the trusted run also matches the requested statement. | No measured system performance, inference quality or empirical interpretation of `p` or `l`. The rest of the file is audited, not independently specified by this challenge. |
| Research Factory | The persisted object passes its v1 structure, semantic conditions and canonical digest. | The validator does not run a proof checker. |
| OpenCode Tooling | The pinned JSON file, named theorem, reported proof status, export digest, holes and axiom policy satisfy the formal reference. | The binder does not replay Lean. The proof is not an empirical artifact. |

### Final bundle run — 2026-12-13

**Passed in order, 23:40:50–23:54:05 UTC (13 min 15 s).** The working tree was based on `edbe19dd39edc3a545870a5733c2a0ec1438640e`. The local evidence archive is `.local/logs/lean-bundles-PBVsUsOH/`. `gauntlet4/order` records start and finish times to the second; the times below are wall-clock differences including startup. Test scratch was a private, ignored `.scratch/` on the project disk, removed after the run. The installation was not rebuilt. All ten helper manifest entries matched.

| Step | Seconds | Result |
| --- | ---: | --- |
| `npm run typecheck` | 3 | Passed |
| `npm test` | 124 | 49 passed, 0 failed, skipped, cancelled or pending |
| `npm run native` | 170 | 3/3 radar challenges verified; all three noisy drafts shortened by 39 UTF-16 units and matched. The `energy` edit went from 210 to 79 units. `[1,0,2]` matched on replay. The verifier rejected a dropped premise and an admission; `present` rejected an altered receipt. |
| `npm run bench` | 27 | 120 warm edits, 120 analyses and 120 cleanups; four profiles |
| `npm run permissions` | 17 | 23 malformed calls rejected before approval. Export allowed once, replay independently denied. Three pending requests cancelled without losing the other session's prompt. No Lean processes remained on archive, move, removal or unload. |
| `npm run recovery` | 19 | Four pathological inputs failed as intended for both check and simplify. 600 theorems elaborated in 809 ms. Four interruptions, two forced crashes and a final successful audit. |
| `npm run soak` | 260 | 588 timed calls, six sessions, four profiles, 190 distinct branch revisions, bursts of 16. Both repair loops verified and matched; stale and foreign handles refused, rebuilt library visible. |
| README through `node scripts/native.mjs` | 65 | Exact `js` block: `energy`, `audited`, comparison `matched`, both kernels, 6,838 declarations visited |
| `node scripts/interop.mjs …` | 110 | Real file issued, persisted, reread, independently replayed twice, validated and bound; empirical misuse rejected |

**Persisted result.** `live4/Bayes.bundle.json` is 7,791 bytes. It preserves all 1,639 UTF-8 bytes of `Bayes.lean`, with no session receipt. It contains 20 roots, one challenged target (`StageB.change`), zero holes and no audit diagnostics. The optional analysis reported four findings outside that target. Both replays visited 7,548 declarations, checked `inhabitedChange`, and used `leanchecker` and `lean4lean`. The only reported axioms were `Classical.choice`, `Quot.sound`, `propext`. The server without an owner returned `audited` / `embedded`; the independent owner-configured server returned `verified` / `trusted`.

Research Factory reproduced the canonical digest, also identical to `live3` despite a different timestamp. OpenCode Tooling accepted the **file** digest with the checked export, no issues and `dischargesEmpiricalClaim: false`. Substituting the bundle for `live4/measurement.json` produced exactly `FORMAL_BUNDLE_AS_EMPIRICAL_ARTIFACT`.

| SHA-256 input | Digest |
| --- | --- |
| `Bayes.lean` | `61941de2a64450dcebdb58acb32827ae3dd32bd88c95881a602727cf85aa3e5b` |
| Canonical `bundleSha256` | `ef228e41a7071da9ca116f9295b4368f1312e5aae67668835301d5c1dfefffa0` |
| File bytes for `expectedBundleSha256` | `a80f4ff6b227ec1f4cccf24ee9848a13d134414cba1290833ff262957196cf94` |
| Checked proof export | `f404bbfd84c9c036b73d4cc311ab6a0dc3532cb005f59d1ba37f0a6011d04174` |
| Checked witness export | `24a8ee6df8aa70ee8fd45914ea5b4f8367c99138abe12dfb52631d4a2193897c` |
| Research Factory `schemas/lean-bundle.v1.json` | `6b16c1ed7e83cfc4d2bb5b54d35856f21d2fe670244bc7a54f6642cd4de9c5f5` |
| OpenCode Tooling `src/epistemic/bind.ts` | `00972b68093ad7bf88899e1eb80a1fbd57cf1f2752b1f727f7a78520c083d6b6` |
| `gauntlet4/inputs.sha256` (50 inputs, including README, excluding this report) | `57bf3b69fae028e0cb17c17dc401e277086d549c6f733e3f27085f1af2208d39` |
| `gauntlet4/results.sha256` (logs, order, README program, two JSON files) | `84138c6a217f68010b229731310fbd28ade3478f1a7fd9a62d6140e62a478c59` |

The disk copy retains the original manifests unchanged. Check their digests against the table above, then rebase the old absolute output paths **in the stream only**. The input manifest describes `6bf3d5c`, not later changes. From the plugin checkout:

```sh
archive=.local/logs/lean-bundles-PBVsUsOH
sha256sum "$archive"/gauntlet4/{inputs,results}.sha256
(cd "$archive" && sed 's|  .*/lean-bundles-PBVsUsOH/|  |' gauntlet4/results.sha256 | sha256sum -c -)
```

Test receipts in `/home/csmith/projects/lean-tools`: `r_3a183cf2ba803e3d_3c7b19434d2b0701474dd82a` (focused checks including permission controls, freshness and RF parity) and `r_3a183cf2ba803e3d_2c7b348453f02ba8af57ec7b` (final run reconciliation, live proof and protected inputs). These are **test** receipts, not required by Lean.

#### Timing and resource observations

All values below are milliseconds unless noted. In `gauntlet4/native.log`, the three challenge runs and their cleaned versions used the same fixtures as the [earlier radar run](#what-the-three-radar-proofs-establish).

| Challenge | Check | Verify | Clean | Compare | Visited |
| --- | ---: | ---: | ---: | ---: | ---: |
| `radar_posterior_reduction` | 1,318 cold | 12,224 | 561 | 12,939 | 7,362 |
| `radar_normalized_trace_nonnegative` | 67 warm | 14,403 | 709 | 15,759 | 8,437 |
| `radar_power_loss_bound` | 188 warm | 13,642 | 837 | 14,307 | 8,263 |

Sequential [benchmark](test/latency.js): nearest-rank **p50 / p95 / p99** per operation. Cold means a new worker, not an empty OS cache. In particular, the 16.4 s Mathlib startup was a single observation. The small warm cleanups are not full proof audits.

| Profile | Cold check | n each | Warm edit | Analyze | Clean |
| --- | ---: | ---: | ---: | ---: | ---: |
| Core | 550 | 20 | 6 / 8 / 9 | 3 / 4 / 5 | 6 / 7 / 8 |
| Project | 580 | 20 | 7 / 8 / 9 | 3 / 4 / 5 | 7 / 8 / 13 |
| Radar | 1,422 | 40 | 40 / 50 / 270 | 2 / 3 / 4 | 8 / 10 / 15 |
| Mathlib | 16,418 | 40 | 41 / 49 / 57 | 2 / 3 / 5 | 8 / 11 / 12 |

The [soak](scripts/soak.mjs) includes queueing and native dispatch. Of 198 checks, 61 reported worker reuse, 133 were cold and four had no warm flag. The four exports used existing receipts, one per profile. Each replay repeated the proof checks. With four observations, the p95 and p99 are simply the maximum, not estimates of a service guarantee.

| Operation | n | p50 | p95 | p99 | Max |
| --- | ---: | ---: | ---: | ---: | ---: |
| `check` | 198 | 1,589 | 9,052 | 11,382 | 12,017 |
| `inspect` | 192 | 956 | 5,176 | 7,675 | 8,320 |
| `search` | 152 | 1,285 | 4,241 | 6,544 | 6,700 |
| `simplify` | 22 | 71 | 4,989 | 5,648 | 5,648 |
| `verify` | 8 | 14,887 | 24,191 | 24,191 | 24,191 |
| `present` | 8 | 3 | 4 | 4 | 4 |
| `export_bundle` | 4 | 2,543 | 5,229 | 5,229 | 5,229 |
| `verify_bundle` | 4 | 7,075 | 15,544 | 15,544 | 15,544 |

Recovery reaped cancelled check / verify / simplify / speculative trial calls in 118 / 116 / 115 / 111 ms. Checks after worker and server crashes recovered in 495 and 516 ms. The healthy sibling stayed warm (1 ms in each case).

The [process monitor](scripts/metrics.mjs) observed 1,663 descendant identities during soak. Separate sample peaks: 8 Lean processes, 147 tree-wide FDs, 19,485 MiB RSS, 8,478 MiB PSS, 4 scratch directories and 98.77 MiB of files. RSS duplicates shared pages. Up to three PSS readings were unavailable in a sample and up to three transient zombies were seen. The server had 37 FDs ready, 25 after session removal, 25/25/21/21 across four more cycles and 21 after reload. **Zero owned Lean processes, helpers, guards, Bubblewrap children, zombies and scratch directories** remained at removal and reload or after each of the three interop sessions. The harness also required observed descendants to disappear after server exit. This is bounded teardown evidence, not a claim about other sessions on the host.

### Bundle failures found and retested

Earlier attempts and diagnostics are retained separately in the same ignored archive. They are not runtime inputs.

| Observed failure | Correction and check |
| --- | --- |
| An impossible premise behind a leading `let` was absent from the witness obligation. A narrower allowed-axiom list did not constrain the witness. | Expose head β/ζ redexes before taking each binder. Check the witness's own axiom dependencies against the declared restriction. Rehashed substitutions and the original counterexamples now fail. |
| A comparison could link an original with a rehashed, false witness digest. Failed elaboration was reported as analyzed. | Reproduce the checked original and witness before linking; require successful analysis rather than merely an analysis response. |
| Overlapping CRLF sequences changed on replay. An unpaired surrogate could replace a valid U+FFFD revision. The TS calendar validator accepted year zero. | Keep the original text separately from compiler input, reject malformed Unicode before hashing and match Research Factory's supported years. The live validator and local parser agreed on 38 document cases and six additional timestamp cases. |
| A project-profile challenge could change during a core witness check. A helper-policy or detached Mathlib revision change during the final kernel run could go unnoticed. | Revalidate all participating profiles and the policy at publication. Include Mathlib HEAD in non-core freshness checks, not as a host stamp in portable identities. The tests change a disposable project and simulate manifest and HEAD drift in memory; neither modifies the installation. |
| Cancellation could start a project copy or wait for a file hash. Repeated receipts retained an entire library inventory each. | Check cancellation before copying, pass the signal into reads/streams, reconstruct the environment on receipt lookup and clear receipts on close. The pre-snapshot cancellation control observed zero copies; its successful control made at least two. |
| Malformed original/witness combinations could prompt before failing. | Separate persisted-document validity from replay eligibility. The V2 tests include failed originals, explicit and implied witness target counts, reordered targets and invalid binder permutations. Actual binder counts and dependencies are checked by Lean after approval. |
| The first run passed 44 tests, native, bench and permissions, then failed the warm-sibling assertion in recovery. | The diagnostic showed a good, unchanged but cold sibling after a four-way burst on a three-slot host. Re-establish the sibling after pressure, then test uninterrupted reuse across cancellation and crashes. The corrected run (`gauntlet2/`) passed 48 tests and every driver, including README and interop, before the last preflight and policy checks were added. |

### Independent bundle reviews

Fresh GPT-6.3 Astra `#max` reviewers examined the integrated code, then the final change to Mathlib freshness and argument validation. Review was read-only. The lead ran the commands, reproduced counterexamples and checked the fixes. The input manifests identify all source and test snapshots, not proof receipts.

```text
STATUS: complete
BASELINE: edbe19dd39edc3a545870a5733c2a0ec1438640e; new bundle files absent
CURRENT: reviewed inputs gauntlet3/inputs.sha256 → gauntlet4/inputs.sha256; final version committed as 6bf3d5c
INCLUDED_PATHS:
- src/environment.ts, src/lsp.ts, src/sandbox.ts, src/server.ts, src/service.ts, src/verify.ts
- src/bundle.ts, src/bundle-schema.ts, lean/Witness.lean
- Final delta: src/server.ts, src/environment.ts, src/bundle-schema.ts, scripts/permissions.mjs, test/bundle.test.ts
CONTEXT_PATHS:
- lean/Admissions.lean, lean/Export.lean, lean/Audit.lean, src/capacity.ts, src/transport.ts, src/simplify.ts
- test/authorization.test.ts, test/bundle-schema.test.ts, test/bundle-witness.test.ts, scripts/interop.mjs, scripts/provision.sh
CONTEXT_BASELINES:
- Per-path SHA-256s in the two manifests; test/bundle.test.ts and scripts/permissions.mjs became reviewed changes in the final delta.
EXCLUSIONS:
- External repositories, installation internals and live execution; separately checked by the lead.
MODES:
- contract: complete — proof and witness soundness, owner challenge vs embedded statement
- correctness: complete — JSON contract, source identity and comparison replay
- concurrency: complete — lifecycle, freshness, resource retention and cancellation
FINDINGS:
- No unresolved findings. REV-contract-1–2, REV-correctness-1–4 and REV-concurrency-1–5 resolved as above.
COVERAGE:
- Exported declaration graph, both kernels, witness telescope and constants, replayed inputs and final publication.
GAPS: none for the requested static scope
```

```text
STATUS: complete
COMPONENTS:
- src/server.ts, src/service.ts, src/bundle-schema.ts — V2 Effect plugin, typed tools and session dispatch
SCHEMA_EVIDENCE:
- https://opencode.ai/v2/docs/build/plugins — package entrypoint
- https://opencode.ai/docs/build/plugins/effect — scoped transform and lifecycle
- https://opencode.ai/docs/permissions — action and canonical directory resource
- Installed @opencode/plugin and @opencode/schema 2.5.1 declarations — tool options, cancellation and permission assertions
CHECKS:
- F1–F8 resolved. npm run typecheck and npm run permissions passed, including 23 malformed calls before approval.
GAPS: none for component review; the public client rather than the visual TUI exercised approvals
```

### Bundle production wiring audit

The independent Astra `#max` auditor traced the code later committed as `6bf3d5c` and reviewed the final run evidence. The lead checked the cited paths, ran the integrations and verified the two manifests. The model was scripted; the OpenCode plugin, sandboxes, proof checkers and consumers were real.

```text
STATUS: pass
FEATURE: Native Lean bundle export, persisted JSON replay and formal-only consumer binding.
AUDITOR: tooling-worker (production-wiring-audit)
HIGHEST_PROVEN_STAGE: PERSISTED/EXPOSED
STAGES:
- DECLARED: proven — package.json:6–7,19–23 and src/server.ts:38–111, eight tools including export and replay.
- LOADED: proven — scripts/native.mjs:80–130 and scripts/session.mjs:46–80, isolated OpenCode 2.5.1; scripts/soak.mjs:89–92, all six sessions see eight tools.
- WIRED: proven — src/server.ts:152–208 → src/service.ts:116–157 → src/bundle.ts:144–248. src/verify.ts:140–189 and lean/Audit.lean:105–142 audit the export and require both kernels; src/lsp.ts:129–138 is not proof authority.
- ENABLED: proven — src/server.ts:159–190 and scripts/permissions.mjs:14–25,33–85, explicit directory approval, separate replay denial and 23 invalid inputs rejected before prompting.
- EXERCISED: proven — scripts/interop.mjs:30–64 and src/bundle.ts:198–246, real source, caller persistence and two fresh receipt-free replays. gauntlet4/readme.log covers the linked comparison.
- OUTCOME: proven — gauntlet4/interop.log, 7,548 declarations and the same export in both runs. src/bundle.ts:103–123 and lean/Witness.lean:34–49 check the witness. Embedded-only audit, trusted match and README comparison returned the expected distinct results.
- PERSISTED/EXPOSED: proven — scripts/interop.mjs:49–51,66–100, live4/Bayes.bundle.json passed RF validation, canonical hashing and the separate exact-file binding. Empirical substitution was refused.
FINDINGS:
- None.
COVERAGE:
- Native execute → session service → dual-kernel replay → persisted JSON → rf_kit/commit.py:264–299 and src/epistemic/bind.ts:719–816,879–891 in the consumer checkouts. scripts/session.mjs:81–101,112–120 checked teardown.
GAPS:
- None for the isolated-server, same-installation claim. No global registration, second machine, numerical implementation or empirical transfer was tested.
```

## Simplification and statement matching

Call `tools.lean.simplify({rev})` or pass `{code, profile?, imports?}` directly. `target` selects a fully qualified theorem. No initialization, registration of a baseline or prior verification is required. You can start with `check`, `simplify` **or a successful inline `verify`** and pass the returned `rev` to another tool. The original `rev`, `ok` and `diagnostics` describe the input. `candidate` is either `null` or `{rev, code, edits}`; both revisions remain usable. Apply the edits to the **original** source, from last to first. Positions count UTF-16 code units, starting at zero, excluding the injected import lines. CRLF is normalized to LF for elaboration; raw source identities remain distinct.

The interactive and verification paths deliberately do different work:

| Code Mode call | What it establishes |
| --- | --- |
| `check({code, profile?, imports?})` | Interactive diagnostics, declaration names and a revision, including for broken drafts |
| `inspect({rev, at})` | Goals, expected types and hover text at submitted positions |
| `search({rev, query, by})` | Declarations from the loaded environment, including local ones; `by` can be `name`, `exact` or `type` |
| `simplify({rev, mode?, target?})` | Findings and an optional re-elaborated draft, **not** verification |
| `verify({rev, against?, order?})` | Independent export audit; optionally compare with an earlier receipt. Alternatively choose `targets` or a configured `challenge` |
| `present({receipt})` | Checked evidence, submitted Lean and Markdown, with optional informal `summary` and `latex` |
| `export_bundle({receipt})` | Portable JSON for an uncompared proof; see [other forms](#proof-bundles) |
| `verify_bundle({bundle})` | Fresh replay of the exported proof, independent of session receipts |

- `mode: "analyze"` reads completed Lean command snapshots without editing the submitted proof. Findings carry a target, kind, range and message. `unusedHypothesis` examines the elaborated proof, not textual occurrences. `generatedName` flags names such as `x_1` and `«aux✝»`; `shadow` checks the local context. `binderOrder` looks for explicit binders of the same type that first occur in reverse order in the conclusion. `complexity` flags eight or more parameters or top-level steps, or a nested proof spanning at least five lines. `opaqueExpression` highlights explicit equality transports such as `Eq.mp`. These are prompts for judgment, not a complete linter. `suggestion` exposes Lean's own whole-step `TryThis` text from tactics such as `simp?` and `exact?`. The tool doesn't inject potentially expensive `exact?` searches into every proof.
- `redundantImports` lists extra imports already reached from the profile in Lean's import graph. Try omitting them in a new inline submission and verify it. For instance, the `core` profile imports `Lean`, so `Lean.Meta` and `Init` were reported as redundant; a fresh receipt comparison passed after omitting both. A module with no obvious constants may supply syntax, tactics or instances. The cleaner doesn't change the worker's imports, reorder declarations, invent domain names or remove public hypotheses.
- Default `clean` additionally tries deleting top-level `have`/`let`, `skip` and rewrite steps and replacing verbose proofs with short closers such as `rfl`, `assumption`, `simp`, `positivity` or `ring`. It batches deletions, splitting rejected groups. For optional closers, error locations discard bad guesses; the remaining group must pass another complete check. `deadHave` and `redundantTactic` mean removable **in that cleanup**, not logically independent. Only ordinary parsed `theorem … := by …` bodies are edited. Bodies with comments, string literals or `calc` are left alone. Edits are finite and length-decreasing; this is not a global shortest-proof search. Individual tactics can still need interruption.
- All trials use one exclusive document lease. The worker checks diagnostics, declaration fingerprints and dependencies on every accepted trial, including a replay after a failed last trial. Errors, known admissions and disallowed axioms suppress proposals; see `blocked`. The LSP and hashes are advisory. A warm draft is **never** a receipt. Worker scratch is read-only to prevent speculative file writes from leaking between revisions. This isn't rollback of arbitrary in-memory metaprogram effects.

For stronger evidence, pass a successful `verify` receipt as `against` instead of `targets` or `challenge`. Its issuing session, project, policy and original environment must still be valid. The verifier rebuilds the original separately and requires the **exact SHA-256 of the previously checked export**; nondeterministic export drift fails closed. This costs a second compilation but avoids retaining large export graphs in session memory. The candidate undergoes the full fresh audit and both kernel checks. A successful `audited` result records `comparison.receipt`, `comparison.exportHash`, `comparison.order` and `comparison.reduced`; `present` renders the comparison. The nested receipt and hash identify the **original**, while the top-level `receipt`, `exportHash` and `rev` identify the **candidate**. It never inherits `verified`.

The auditor compares every original target by name, with matching universe parameters, all binder domains, the conclusion and the recursive dependencies of both statements. Term binder spelling can change. With one target, `order` lists **all old zero-based positions in new order**, including implicit binders, hypotheses and leading `∀`/implications. Each telescope opens over the same distinct rigid variables; there is no permutation search. Default order is positional. `reduced` lists targets needing leading `let` expansion or a head β step on the conclusion. This conservative relation is not full definitional equality, arbitrary algebraic equivalence or source API identity (e.g. binder annotations). The kernels check the exports; the separate auditor checks the relation. Owner challenges still use the original Lake comparison.

An unrestricted proof of `P ↔ Q` would be useless: once both theorems are proved, `⟨fun _ => proofQ, fun _ => proofP⟩` works even for unrelated statements. The [adversarial tests](test/equivalence.test.ts) instead require rejection of a changed conclusion with such a bridge, altered definitions, invalid dependent permutations, dropped conditions, missing targets, forbidden axioms and admissions. Expired or foreign handles cannot establish a comparison.

### A worked cleanup

The example timings here and the radar, latency, concurrency and recovery tables below describe the **pre-bundle simplification baseline**, not the current bundle run.

The [native driver](test/battle.js) starts with this proof:

```lean
theorem energy (x_1 y : ℝ) (spare : y < x_1) : 0 ≤ y^2 + x_1^2 := by
  have «aux✝» : 0 ≤ y^2 := sq_nonneg _
  have wasted := «aux✝»
  rw [add_comm]
  rw [add_comm]
  exact add_nonneg (sq_nonneg _) (sq_nonneg _)
```

Automatic cleanup replaced only the proof in 544 ms (210 → 79 UTF-16 units). It identified two dead `have`s and two redundant rewrites. The two generated names, binder order and unused `spare` were reported, **not** silently rewritten:

```lean
theorem energy (x_1 y : ℝ) (spare : y < x_1) : 0 ≤ y^2 + x_1^2 := by positivity
```

The driver then supplied a human edit:

```lean
theorem energy (i q : ℝ) (h : i < q) : 0 ≤ i^2 + q^2 := by positivity
```

With `against: original.receipt, order: [1, 0, 2]` this matched: `i` stands for `y`, `q` for `x_1`, and `h` for `spare`. Dropping `h` also gives a provable theorem, but **not** the same obligation. Comparison rejected it without a receipt. The [dependent example](test/equivalence.test.ts) similarly moves `f : Fin n → Nat` after `e : a = b` with `[0, 2, 3, 4, 1]`; the inverse permutation fails.

The [other fixtures](test/simplify.test.ts) include a 100-link unused chain removed while preserving a live intermediate, a 100-link *used* chain collapsed to `by assumption` without mislabeling the aliases as dead, a cast inside a multiline proof, and Lean’s own `simp only [Nat.zero_add]` suggestion. The linter correctly recognizes that `by assumption` can use a hypothesis without spelling its name.

## What the three radar proofs establish

The source citations below are relative to the separate `radar-ai` project, which was read only. The [solutions](test/formulas.ts) and [independent challenge statements](test/challenges.ts) are self-contained. Each case inspected an open goal, looked up a local theorem and a library lemma concurrently, verified the named statement, and rendered a receipt with Lean source and informal LaTeX. For the trace proof the driver first applied a quadratic-form hypothesis directly to the diagonal sum, checked the resulting error and goal, then used `Finset.sum_nonneg` from the broken revision to repair it.

For a controlled cleanup test the drivers inserted `have x_1 : True := by trivial` and `skip` at the start of each **real** repaired proof. All five drafts lost 39 UTF-16 units, the size of the inserted noise. A separate control ran the cleaner on the five unmodified solutions: it proposed no further edits. For each noisy variant the returned text and revision matched the unmodified solution exactly. This tests preservation of nontrivial proofs, not a claim that the original examples contained dead steps. Sizes exclude the profile imports.

| Repaired theorem | Noisy → cleaned | Proof content retained |
| --- | ---: | --- |
| `radar_posterior_reduction` | 414 → 375 | Matrix product rewrites using both inverse equations |
| `radar_normalized_trace_nonnegative` | 470 → 431 | Diagonal test vectors and `Finset.sum_nonneg` |
| `radar_power_loss_bound` | 758 → 719 | Origin split and nonlinear bound |
| `bellman_sweep_bound` | 531 → 492 | Induction and `Lab.expectation_bound` |
| `td_update_error` | 550 → 511 | Algebraic identity and absolute-value bound |

| Theorem | `check` | Challenge `verify` | Clean | `verify` against receipt | Declarations visited in challenge audit |
| --- | ---: | ---: | ---: | ---: | ---: |
| `radar_posterior_reduction` | 1,425 ms cold | 13,809 ms | 679 ms | 14,694 ms | 7,362 |
| `radar_normalized_trace_nonnegative` | 88 ms warm | 16,284 ms | 690 ms | 15,804 ms | 8,437 |
| `radar_power_loss_bound` | 191 ms warm | 15,098 ms | 962 ms | 15,642 ms | 8,263 |

1. **Covariance reduction.** For complex square matrices, `PJ = I` and `(J + G)Q = I` imply `P − Q = PGQ`. This does not assume commutation or invertibility of `G`. It does assume both inverse equations. See `range_doppler_psf/formulation.md:395–405` and `radar_sim/inference.py:65–81`.
2. **Default normalized trace.** If the real part of every quadratic form of `P − Q` is nonnegative, its mean real diagonal is nonnegative in positive dimension. This is the uniform case *before* clipping, not a derivation of the quadratic-form hypothesis from the first theorem. See `radar_sim/inference.py:101–117` and `range_doppler_psf/formulation.md:422–436`.
3. **Unit-weight power loss.** For two arrays of length `2m + 1` in `[0,1]` with a common unit origin, the total squared error is at most `2m`. No symmetry is needed for this bound. See `radar_sim/desired.py:107–135`. The second array's bounds are hypotheses, not a guarantee about a numerical solver.

All three challenge submissions returned `verified`. All three cleaned solutions returned `audited` against those receipts. Both `leanchecker --silent --from-export` and `lean4lean --import` accepted each solution export. The only axioms reached in each challenge audit were `Classical.choice`, `Quot.sound` and `propext`. Times above are the plugin's elapsed times for the successful submissions in `binding/native.log`. The Lean receipt strings there are historical identifiers, not reusable credentials for a new session.

## Interactive latency

[The benchmark](test/latency.js) times native calls from inside Code Mode, including dispatch but excluding model and OpenCode startup. Cold means a new worker, **not** a flushed filesystem cache. Sequential `check` edits vary a proof step, using the posterior theorem for radar and Mathlib. The project here has no large library. Separately, each profile analyzes and cleans a sequence of just-checked reflexivity proofs with a redundant `have` and `skip`. Each analysis must flag `x_1` and return no edit; each cleanup must produce a distinct revision ending in `by rfl`.

Times in **ms**. Each warm cell gives **p50 / p95 / p99** (nearest rank, so p99 is the maximum here). `n` is per operation, totaling 120 edits, 120 analyses and 120 cleanups in `accepted/bench.log`.

| Profile | Cold check | n | Warm check | Warm analyze | Warm clean |
| --- | ---: | ---: | ---: | ---: | ---: |
| `core` | 554 | 20 | 6 / 8 / 9 | 2 / 4 / 7 | 6 / 10 / 11 |
| `project` | 571 | 20 | 6 / 8 / 10 | 2 / 3 / 3 | 6 / 8 / 8 |
| `radar` | 1,374 | 40 | 37 / 45 / 50 | 2 / 3 / 4 | 8 / 10 / 12 |
| `mathlib` | 2,397 | 40 | 39 / 47 / 53 | 2 / 3 / 5 | 8 / 10 / 10 |

All sequential warm p95s were below one second. The small cleanup inputs isolate the cost of the warm path. They don't predict how long it will take to simplify a large Mathlib proof or independently verify it. See the real proof timings above and the mixed load below.

## Concurrent native run

`npm run soak` used one authenticated disposable V2 server with six simultaneous sessions. Three rounds mixed the four profiles, up to 16 branch requests in a burst, deliberately broken edits, delayed probes, simultaneous cleanups, fresh verification and rendering. The 190 distinct branch revisions reuse the same theorem name. The run also rejected a foreign receipt. After rebuilding `Lab.Reward`, inspection and simplification rejected the stale revision, comparison with its stale receipt returned `incomplete` without a new receipt, and rechecking found the new declaration through `Lab.Bellman`.

Two concurrent [repair loops](test/workflow.ts) began with incorrect tactics. Both found the failing line, inspected the open goal, obtained a lemma, rechecked the edited proof, matched a separately configured challenge, ran both checkers and presented the receipt. As in the radar cases, the driver then added a redundant `have` and `skip`, cleaned that revision and compared it against the verified original:

- `bellman_sweep_bound`: a one-sided uniform gap after `k` Bellman sweeps is bounded by the initial gap times the discount to the power `k`. The test compiled a four-module diamond (`Lab.Data`, `Lab.Reward`, `Lab.Dynamics`, `Lab.Bellman`). The repair replaced `exact ih i` with `exact mul_le_mul_of_nonneg_left (Lab.expectation_bound M ih i) M.discount_nonneg`. Challenge verification, cleanup and receipt comparison took 11,318 / 1,330 / 11,596 ms.
- `td_update_error`: a convex temporal-difference update has an absolute error bounded by the weighted old error and bootstrap error bound. The repair replaced `exact h` with `exact add_le_add le_rfl (mul_le_mul_of_nonneg_left h ha)`. Challenge verification, cleanup and receipt comparison took 13,732 / 2,482 / 14,002 ms.

**Observed latency in ms**, including native dispatch and queueing. `binding/soak.log` contains 580 timed calls. The two repair loops contribute four checks without a warm flag, so warm/cold rows are a subset. The eight verifications include two RL challenges, two receipt comparisons and one small challenge per profile. The sample maxima for verification and presentation are also their p95 and p99; these are observations, not service guarantees.

| Operation | Calls | p50 | p95 | p99 | Max |
| --- | ---: | ---: | ---: | ---: | ---: |
| Check, all | 198 | 9 | 3,044 | 5,259 | 5,330 |
| Check, warm | 150 | 9 | 22 | 2,864 | 2,871 |
| Check, cold | 44 | 1,950 | 4,897 | 5,330 | 5,330 |
| Inspect | 192 | 3 | 1,763 | 2,772 | 3,712 |
| Exact search | 152 | 3 | 6 | 13 | 1,018 |
| Simplify | 22 | 36 | 2,482 | 2,500 | 2,500 |
| Verify | 8 | 6,417 | 14,002 | 14,002 | 14,002 |
| Present | 8 | 2 | 4 | 4 | 4 |

Mixed check p95/p99 by profile: core 2,478/2,797 ms, project 2,857/3,073 ms, radar 2,349/2,612 ms, Mathlib 5,259/5,330 ms. **Warm means worker reuse, not immediate admission.** Two warm project checks took 2,864 and 2,871 ms. The driver doesn't separate queue time from execution time. Of the 22 cleanups, 12 warm branch calls had p95 53 ms, eight cold branch calls had p95 2,500 ms, and the two larger RL calls above didn't record a warm flag.

Separately, a broken full-Mathlib `Finset` proof exposed the expected sum goal and hover type. Name search took 998 ms for two hits, type search for `Finset.sum LE.le` took 6,077 ms for 916 hits, and exact `Finset.sum_nonneg` took 5 ms for one hit. The repaired statement elaborated; it is not counted as an independently verified challenge.

**Resources.** `scripts/metrics.mjs` sampled the server tree via Linux `/proc`, checking parentage and tracking PID plus start time after reparenting. It saw 485 descendant identities. Sampling was nominally every 200 ms, PSS roughly every second and at explicit probes. Peaks are separate sample maxima. Short-lived processes can be missed, and up to four PSS readings in a sample were unavailable as processes exited.

| Quantity | Observed |
| --- | --- |
| Peak tree RSS / PSS | 35,773 / 10,601 MiB (34.9 / 10.4 GiB); RSS counts shared mappings repeatedly |
| Peak live Lean processes | 13; up to 6 LSP servers and 6 file workers |
| Peak descriptors | 238 tree-wide, 63 in the OpenCode server |
| Peak project snapshot and verification scratch | 6 directories, 100.55 MiB logical file size; excludes sandbox tmpfs and the installed cache |
| Server FDs | 38 ready, 25 after removal, 25/25/25/21 after four create/use/delete cycles, 21 after reload |
| After session removal and after reload | 0 Lean, helpers, guards, Bubblewrap children, zombies and scratch directories at both boundaries |

Up to four transient zombies were seen in a sample. The harness also required disappearance of previously observed descendants after server exit. No unexpected `/proc` read errors were recorded. These counts describe the disposable server tree, not other OpenCode sessions on the machine. They are bounded workload observations, not proof of a leak-free indefinite run.

## Recovery and approvals

`npm run recovery` tested both `check` and `simplify` on malformed syntax, recursive `simp`, typeclass recursion and a divergent tactic. The fixtures use Lean's own recursion and heartbeat controls. All four produced errors; none yielded a candidate. A 600-theorem burst elaborated in 665 ms.

To distinguish cancellation **during** a speculative edit from cancellation of the input, a test tactic starts a subprocess only if the cleaner removes its `marker` binding. The driver first checked the original proof, then observed the subprocess before interrupting. Interruption through observed cleanup took 122 ms for `check`, 74 ms for `verify`, 127 ms for initial `simplify` elaboration and 112 ms inside that pruning trial. After forced file-worker and server crashes, subsequent checks succeeded in 518 and 516 ms respectively. The healthy sibling kept its revision and warm worker (1 ms checks). The final audit passed and reloading during another live tactic left no owned Lean process, zombie or scratch directory. See `accepted/recovery.log`.

`npm run permissions` used the actual [public client](https://opencode.ai/docs/build/client), not a simulated permission store. Ten conflicting input selections failed before approval. `lean_simplify` was allowed once on inline code and denied when called again on the resulting revision. The driver also exercised three simultaneous approvals, rejection of a pending batch, interruption with three prompts pending while another session's request survived, and `always` for `lean_check` reused in a new session. The saved list contained only the canonical directory; a literal `**` did not add a saved pattern, an ambiguous POSIX backslash was refused, and explicit deny remained effective. Archive, move, removal and reload with three pending approvals all released their state. See `accepted/permissions.log`. Selective cancellation within one session is separately tested at the executor boundary, not through the UI.

In a separate native check, a session acquired original and cleaned revisions and receipts, was archived, and reopened under the same session ID. Both old revisions and both `present` requests were rejected. `verify` against the old receipt returned `incomplete`, with no receipt or comparison. A fresh check succeeded on a cold worker.

## Failures found and retested

- **Inline composition and receipt identity.** `verify({code})` previously returned a revision that `simplify({rev})` couldn't resolve unless the code had already been checked. Successful verification now retains that immutable revision after checking cancellation and freshness. Another session still can't use it. A statement match alone could also pass for the noisy input. The native tests now require a distinct candidate revision, a new receipt, the correct original export hash and a `present` result containing the candidate's submitted text.
- **Speculation.** A failed pruning trial wrote a marker in `/tmp` that a subsequent warm branch could read. Interactive `/tmp`, `/dev/shm` and `/work` are now mounted read-only. The regression checks both denied writes and the absence of that marker in the next warm revision.
- **Repeated elaboration.** Bisecting every failed whole-proof guess caused 25 reloads for 12 simple `skip; exact h` proofs. The new regression observes at most three document changes for 100 such proofs and verifies that an adjacent valid `rfl` replacement survives. In harder cases, deleting live tactics can still require many rechecks.
- **Statement comparison.** A direct caller could mutate a verifier input while a compiler was running. Verification now snapshots the source and request before awaiting anything. Comparing only fully reduced forms also rejected a single extra β wrapper after a leading `let`. Each conclusion now offers the original form, the form after expanding leading lets, and an optional head β step, with no reduction of binder domains.
- **Imported axiom omission.** The pinned release reproduced [Lean #15226](https://github.com/leanprover/lean4/issues/15226#issuecomment-7596955105). In the regression, `#print axioms S9` reports no axioms while its constructor reveals `illicit`. The independent graph walk finds `illicit` and rejects the solution. It does not depend on the [upstream fix](https://github.com/leanprover/lean4/pull/17141).
- **Admissions.** A source-token check missed generated admissions and confused some binders and quotations. The solution compiler now examines elaborated `example` types, bodies and auxiliaries. A second check at module end preserves a finding even under `#guard_msgs(drop all)`. A previously missed admission reached only through an imported theorem in an `example` now rejects too. Clean imported controls, harmless syntax quotations and local `sorryAx` binders pass. Tagged compiler diagnostics distinguish transient admissions from unrelated errors with the same wording.
- **Trust and substitution.** The separate export audit rejects private unused admissions, unexpected axioms, `native_decide`, missing or foreign targets, changed challenge statements and altered definitions behind unchanged statements. Altered and foreign-session receipts fail. The renderer identifies the submitted revision, environment, policy, export and whether a trusted challenge was matched.
- **Native decoding.** An intermediate top-level input union silently lost `rev` or `challenge` on OpenCode 2.5.1 despite correct raw call metadata. The observed result was a missing local declaration or an unchallenged `audited` result, not `verified`. A single object schema with runtime constraints now preserves the fields. The native test requires a `Scratch` hit and an `incomplete` unknown-challenge result with no receipt.
- **Latency and search.** The first mixed run lost all six transports. A separate diagnostic found expensive repeated heap statistics in the host; the plugin now captures the ceiling once and samples live heap usage. Search no longer injects `run_cmd` into the user's buffer. It reads the LSP's final snapshot, including declarations before an unfinished comment or `#exit`. On a broken Mathlib draft, the old name/type/exact lookups took 8,771/10,448/118 ms. These are diagnostic observations, not matched performance trials.
- **Isolation and retirement.** Revisions are immutable across overlapping leases. Tests include delayed UTF-16 probes, project snapshots, host-path isolation, rejection of nonregular entries, pressure during a fragmented frame, and cancellation while the queue is saturated. Eviction waits for cleanup. A closing idle worker now supplies the next cold slot before an unrelated warm worker is evicted.
- **Worker supervision.** Bubblewrap can keep protocol pipes open after a child loses them. The PID guard checks both descriptor identities, handles a thread outliving its leader, and reaps a normal exit before confirming a lost pipe. Small fixture budgets exercise private-memory and scratch exhaustion without filling the host. The guard samples at 50 ms; this is not a proof deadline.
- **Approvals and shutdown.** Promise-based permission assertions left stale prompts on interruption; issuing `reject` as cleanup could cancel unrelated approvals. The scoped Effect now withdraws the pending assertion itself. An explicit matching `location.shutdown` handler also stopped live tactics that outlasted a reload during early tests.

## December 13 simplification checks and review (before bundles)

Base: `11a5c70051335d71df8ea3fb14041ec5ba5bf642`. The implementation and tests were subsequently committed as `edbe19d`. `TMPDIR="$PWD/.local" bash scripts/helpers.sh` rebuilt the helpers. All ten entries in `.local/helpers.sha256` passed. The run manifest separately includes both interactive plugins.

`npm run typecheck`, `npm test` (30 passed, none skipped or cancelled) and the five drivers above passed in order. The [README example](README.md#code-mode) ran through native Code Mode: `audited`, both kernels, no holes, no challenge and a rendered comparison for the `by positivity` solution. After strengthening the receipt/source assertions in **only** `test/battle.js` and `test/workflow.ts`, we reran typecheck, `native` and `soak`. The product and other test inputs were unchanged. The tables use these last runs where applicable.

Local test receipts, all in scope `/home/csmith/projects/lean-tools`. These identify checks, **not** Lean proofs:

| Evidence | Receipt |
| --- | --- |
| Inline audit → cleanup → fresh comparison, with cross-session rejection and removal of two redundant imports | `r_3a183cf2ba803e3d_341a9812445ee00ff0bc869c` |
| Full sequential run and README: `accepted/` log and measurement checks | `r_3a183cf2ba803e3d_8093b091b62beb93f790932d` |
| Final `binding/` assertions, manifest comparison, nearest-rank recomputation, 580 timed calls and cleanup | `r_3a183cf2ba803e3d_de606260064765b71922b3a9` |
| Five untouched proofs and exact source and revision restoration after inserted noise | `r_3a183cf2ba803e3d_38331371f2c34c47e5df226a` |
| Explicit native replay of both revisions and receipts after archive and reopen | `r_3a183cf2ba803e3d_288d820594bcfe038627301b` |

In the original checkout, `sha256sum -c .local/logs/simplify-v1/binding/{inputs,results}.sha256` checks the 38 implementation, helper and test inputs and the combined results. The manifest SHA-256s are `c4f0ef31b1161eb4e325827dfe94d5610fad576e1dc44976f4bcd27060216c15` and `2859a5100979064b42710d97321b19d24e18e9fccd2efd1ba83e59b49d16c74b` respectively. `accepted/readme.sha256` binds the README. Earlier interrupted runs and incomplete fixtures were kept separately for diagnosis, not counted as passes.

### Independent review

The initial Neon design pass and Astra soundness review preceded implementation. Fresh read-only Astra `#max` reviewers checked the integrated change and fixes. Reviewers traced source and assessed the supplied evidence; the lead ran the tests. No confirmed finding remains open.

| Review | Scope and resolution |
| --- | --- |
| Correctness | `lean/Readability.lean`, `src/simplify.ts`: top-level vs nested proof boundaries, UTF-16 edit spans, alias chains, failed batch rollback and bounded retries for optional closers. `test/battle.js` and `test/workflow.ts` now verify which revised text was presented. |
| Concurrency | `src/lsp.ts`, `src/sandbox.ts`, `src/environment.ts`, `src/service.ts`: exclusive leases, cancellation, worker retirement, rejected-trial filesystem isolation and publication only after freshness checks. |
| Soundness | `lean/Audit.lean`, `lean/Admissions.lean`, `src/verify.ts` and service integration: fixed target sets, rigid dependent reordering, limited conclusion reduction, input snapshots, export binding, axiom policy and no transfer of challenge status. |
| OpenCode component | `src/server.ts` and `src/service.ts`: V2.5.1 Effect registration, schema preservation, scoped permissions and usable inline verification revisions. Checked against the installed package declarations and official sources linked above. |

### Production wiring audit

**Pass through PERSISTED/EXPOSED.** A fresh read-only `tooling-worker` traced the six-tool plugin and receipt-bound statement matching. Exposure here means native tool results and `present`, not persistent handles. The explicit archive replay above supplemented the audit's teardown and foreign-handle evidence.

| Proven stage | Evidence |
| --- | --- |
| Declared | `package.json:6–7`, `src/server.ts:30–83` — package entrypoint, six schemas and comparison evidence |
| Loaded | `scripts/native.mjs:114–131,157–185`, `scripts/helpers.sh:11–15`, `src/lsp.ts:43–44`, `lean/Readability.lean:286` — actual V2 resolution and Lean handler registration |
| Wired | `src/server.ts:124–180`, `src/service.ts:71–103`, `src/lsp.ts:141–165`, `src/verify.ts:111–170`, `lean/Audit.lean:43–103,130–142` — session dispatch, trial rechecks, fresh export comparison and both kernels |
| Enabled | `src/server.ts:131–163`, `scripts/permissions.mjs:29–56,84–115` — validation before approval, canonical directory, `once`, rejection and saved approvals |
| Exercised | `test/battle.js:9–18,51–99`, `test/latency.js:28–45`, `scripts/recovery.mjs:67–87`, `scripts/soak.mjs:32–49,83–126` — real inline and revision calls, interrupted trial and six concurrent sessions |
| Outcome | `src/simplify.ts:78–96,186–203`, `src/verify.ts:153–170`, `binding/native.log`, `binding/soak.log` — shorter drafts, five challenge matches, fresh candidate audits, reorder accepted and premise removal rejected |
| Persisted/exposed | `scripts/native.mjs:184–198`, `scripts/session.mjs:68–81,106–111`, `src/verify.ts:181–207`, `test/workflow.ts:159–165` — result read from public session context, candidate source, receipt and comparison presented |

## December 12 baseline (before simplification)

Retained test receipts, scoped to the original checkout (`$HOME/projects/lean-tools`). These are test-run evidence, not Lean proof receipts.

| Checks | Result | Receipt |
| --- | --- | --- |
| `npm run typecheck`, `npm test`, `npm run permissions`, `npm run recovery` | pass, 17/17 tests, approvals and recovery | `r_3a183cf2ba803e3d_bbb6c9a4b6e8c53c75430e69` |
| `npm run native`, `npm run bench` | pass, 3/3 verified radar proofs and 120 warm edits | `r_3a183cf2ba803e3d_4c5d58f18fdbcf6962f855db` |
| README example in native Code Mode | pass, `audited` without a challenge; both kernels, no holes, receipt rendered | `r_3a183cf2ba803e3d_550de50d37f3bf49b9539e47` |
| Cross-check raw `npm run soak` and benchmark results | pass, 554 timings, nearest-rank summaries and zero final counts | `r_3a183cf2ba803e3d_ee9ff388418e839a2a7f69fb` |

The baseline soak ran separately and exited successfully. Its raw result has SHA-256 `7d3475f6e2d6909090d2bf3c0c2a5bee7442bb9fc0b7f2558689206460cf45f2`. The earlier `.local/logs/stress-s8.sha256` manifest (digest `cde978b34c6b99a72f4ae24a788c96145a5bc6081b755bd88e81333580daea76`) describes those **older** sources and results. The earlier failing runs remain in `.local/logs/`, including `soak-first.err`, `soak-second.err` and `recovery-first.log`. The baseline's review and wiring evidence at `11a5c70:TESTING.md` doesn't cover the sixth tool.

## Verification and trust boundaries

`check.ok` means interactive elaboration succeeded, not that a proof is complete. `verify` compiles the submission again in a fresh sandbox. It returns a receipt only for these two results:

- **`audited`**: All new exported declarations, including unused private helpers, are audit roots. A separate auditor walks their types, values (including opaque bodies), inductive families, constructors and recursor rules. Missing references fail the audit. Only `propext`, `Classical.choice` and `Quot.sound` are permitted axioms. Both `leanchecker --silent --from-export` and `lean4lean --import` must accept the same export.
- **`verified`**: The audit also matches a separately configured challenge. The plugin option `challenges` maps an ID to `{profile?, imports?, code, targets, publish?}`. The caller supplies the ID, not the challenge body or targets. `publish` controls whether the challenge code may be included in a [portable bundle](#proof-bundles). Lake's comparator checks theorem signatures and the definitions they depend on. The placeholders in [the challenge fixtures](test/challenges.ts) specify obligations, not proofs.

`present` renders the source and evidence for a receipt. Use `evidence.statements` for the kernel types; summaries and LaTeX are informal. Receipts bind the revision, environment, audit policy, target set, export digest and any challenge identity. They record a past result, not the current filesystem. Recheck after changing dependencies.

## Boundaries for registration

- The receipt certifies the checked export, not a source-to-binary provenance chain. The elaboration linter is supplemental; it does not attest arbitrary metaprogram behavior. Informal notation, numerical code and physical assumptions are outside the proof.
- Use owner-controlled challenge statements and imports. The installation and local toolchain must remain trusted. `project` uses compatible prebuilt modules, not arbitrary Lake builds. No dependency-security audit or cross-platform compatibility claim was made.
- Idle workers can be evicted; revisions and receipts remain in session memory until retirement. Long sessions can retain increasing amounts of source and evidence. The queue and sampled guard are not OS-wide CPU, process or memory limits. A nonterminating call retaining both pipes can require interruption.
- Lean runs without access to the host network or home. Host mounts are read-only. Unlike interactive workers, fresh compiler processes have private writable temporary storage for module artifacts. The PID guard samples anonymous memory and swap, not large shared library mappings.
- Approvals used the real server and public client, not visual TUI interaction. Each `lean_<operation>` checks the canonical project directory, not the proof text. OpenCode's default policy can allow new actions. Set explicit [V2 permission rules](https://opencode.ai/docs/permissions) for `lean_*`, using `ask` or `deny` outside trusted projects. The tests require no changes to global configuration, shell startup or default toolchains.
