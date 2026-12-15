import { realpathSync } from "node:fs"
import { environment, revision, type Revision, type Source } from "./environment.ts"
import { Workers, type Position, type Query } from "./lsp.ts"
import type { SimplifyOptions } from "./simplify.ts"
import { Verifier, type AuditInput, type Challenge } from "./verify.ts"
import { capacity } from "./capacity.ts"
import { exportBundle, verifyBundle, type ExportOptions } from "./bundle.ts"
import type { Bundle } from "./bundle-schema.ts"

export class LeanService {
  #project: string
  #workers = new Workers()
  #revisions = new Map<string, Revision>()
  #simplified = new Set<string>()
  #challenges: Record<string, Challenge>
  #verifier: Verifier
  #shutdown = new AbortController()
  #active = new Set<Promise<unknown>>()

  constructor(project: string, challenges: Record<string, Challenge> = {}) {
    this.#project = realpathSync(project)
    if (this.#project !== project) throw Error("Use the approved canonical project directory")
    this.#verifier = new Verifier(project, challenges)
    this.#challenges = structuredClone(challenges)
  }

  #existing(key: string) {
    const rev = this.#revisions.get(key)
    if (!rev) throw Error("Unknown or expired Lean revision")
    this.#fresh(rev)
    return rev
  }

  #fresh(rev: Revision) {
    if (environment(this.#project, rev.profile).id !== rev.env.id)
      throw Error("Stale Lean revision; dependencies changed. Check the source again.")
  }

  async #run<T>(signal: AbortSignal | undefined, body: (s: AbortSignal) => Promise<T>) {
    const stop = this.#shutdown.signal
    const combined = signal ? AbortSignal.any([signal, stop]) : stop
    combined.throwIfAborted()
    const task = body(combined)
    this.#active.add(task)
    try { return await task } finally { this.#active.delete(task) }
  }

  check(input: Source, signal?: AbortSignal) {
    return this.#run(signal, async s => {
      const rev = revision(this.#project, input)
      const checked = await this.#workers.check(rev, s)
      this.#fresh(rev)
      this.#revisions.set(rev.rev, rev)
      return checked
    })
  }
  inspect(input: { rev: string; at: Position[] }, signal?: AbortSignal) {
    return this.#run(signal, async s => {
      const rev = this.#existing(input.rev)
      const results = await this.#workers.inspect(rev, input.at, s)
      this.#fresh(rev)
      return results
    })
  }
  search(input: Query & Partial<Omit<Source, "code">> & { rev?: string }, signal?: AbortSignal) {
    return this.#run(signal, async s => {
      if (input.rev !== undefined && (input.profile || input.imports)) throw Error("Revision already determines imports")
      const rev = input.rev !== undefined ? this.#existing(input.rev) : revision(this.#project, {
        code: "", profile: input.profile ?? "radar", imports: input.imports
      })
      const hits = await this.#workers.search(rev, input, s)
      this.#fresh(rev)
      return hits
    })
  }
  #resolve(input: Partial<Source> & { rev?: string }) {
    if ((input.rev === undefined) === (input.code === undefined)) throw Error("Pass either rev or code")
    if (input.rev !== undefined && (input.profile !== undefined || input.imports !== undefined))
      throw Error("Revision already determines imports")
    return input.rev !== undefined ? this.#existing(input.rev) :
      revision(this.#project, { code: input.code!, profile: input.profile, imports: input.imports })
  }
  simplify(input: Partial<Source> & SimplifyOptions & { rev?: string }, signal?: AbortSignal) {
    return this.#run(signal, async s => {
      const rev = this.#resolve(input)
      const { result, edited } = await this.#workers.simplify(rev, { target: input.target, mode: input.mode }, s)
      s.throwIfAborted()
      this.#fresh(rev)
      this.#revisions.set(rev.rev, rev)
      if (edited) {
        this.#revisions.set(edited.rev, edited)
        this.#simplified.add(`${rev.rev}:${edited.rev}`)
      }
      return result
    })
  }
  verify(input: Partial<Source> & AuditInput & { rev?: string }, signal?: AbortSignal) {
    return this.#run(signal, async s => {
      const rev = this.#resolve(input)
      const audit = {challenge:input.challenge, targets:input.targets?.slice(),
        against:input.against, order:input.order?.slice()}
      const evidence = await capacity.run(s, () => this.#verifier.verify(rev, audit, s))
      s.throwIfAborted()
      // Successful inline verification is also an entry point: the returned
      // revision must be usable without first resubmitting the source to check.
      if (evidence.receipt) {
        this.#fresh(rev)
        this.#revisions.set(rev.rev, rev)
      }
      return evidence
    })
  }
  present(input: Parameters<Verifier["present"]>[0], signal?: AbortSignal) {
    return this.#run(signal, async () => this.#verifier.present(input))
  }
  export_bundle(input: ExportOptions & Partial<Source> & { rev?: string; receipt?: string; targets?: string[];
      challenge?: string }, signal?: AbortSignal) {
    return this.#run(signal, async s => {
      const options = structuredClone(input)
      const { receipt, challenge, targets } = options
      let record: ReturnType<Verifier["record"]>
      if (receipt !== undefined) {
        if ([options.rev, options.code, options.imports, options.profile, challenge, targets].some(v => v !== undefined))
          throw Error("Receipt already determines source and targets")
        record = this.#verifier.record(receipt)
      } else {
        if (challenge !== undefined && targets) throw Error("Choose targets or challenge")
        if (options.original) throw Error("A comparison requires a receipt")
        if (typeof options.witness === "object" && targets && targets.length !== 1)
          throw Error("A witness requires exactly one target")
        const source = this.#resolve(options)
        // Inline export can preserve rejected/incomplete outcomes too. It
        // never creates a hidden live receipt or publishes a revision.
        const evidence = await capacity.run(s, () =>
          new Verifier(this.#project, this.#challenges).verify(source, {targets, challenge}, s))
        record = { source, evidence, challenge }
      }
      const {source, evidence} = record
      this.#fresh(source)
      const comparison = evidence.comparison
      const previous = comparison && this.#verifier.record(comparison.receipt)
      const simplified = previous && this.#simplified.has(`${previous.evidence.rev}:${source.rev}`)
      const analysis = options.analyze && (await this.#workers.simplify(source, {mode:"analyze"}, s)).result
      const {findings, blocked, redundantImports} = analysis || {findings:[], blocked:[], redundantImports:[]}
      const readability = { analyzed:!!analysis && analysis.ok, findings, blocked, redundantImports,
        simplifiedFromExportHash: simplified ? comparison!.exportHash : null }
      const bundle = await capacity.run(s, () => exportBundle(this.#project, this.#challenges, this.#verifier,
        record, options, readability, s))
      this.#fresh(source)
      return bundle
    })
  }
  verify_bundle(input: { bundle: Bundle; original?: Bundle }, signal?: AbortSignal) {
    return this.#run(signal, s => {
      const {bundle, original} = structuredClone(input)
      return capacity.run(s, () => verifyBundle(this.#project, this.#challenges, bundle, original, s))
    })
  }
  async close() {
    this.#shutdown.abort()
    await Promise.allSettled([...this.#active, this.#workers.close()])
    this.#revisions.clear()
    this.#simplified.clear()
    this.#verifier.clear()
  }
}
