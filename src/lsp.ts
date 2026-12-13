import { Transport } from "./transport.ts"
import { spawnLean, finished } from "./sandbox.ts"
import { capacity } from "./capacity.ts"
import { profiles, type Revision } from "./environment.ts"
import { readability, simplifyProofs, type SimplifyOptions } from "./simplify.ts"

export type Position = { line: number; character: number }
type Range = { start: Position; end: Position }
type Diagnostic = { range: Range; severity: number; message: string }
type SymbolInfo = { name: string; children?: SymbolInfo[] }
type Hit = { name: string; type: string; module: string; doc: string | null }
export type Query = { query: string; by?: "exact" | "name" | "type"; cursor?: number; count?: number }

const uri = "file:///work/Scratch.lean"
const textDocument = { uri }
function diagnosticsFor(rev: Revision, ds: Diagnostic[]) {
  const adjust = (p: Position) => ({ ...p, line: p.line - rev.lines })
  return ds.map(({ message, severity, range }) => ({
    message, severity, range: { start: adjust(range.start), end: adjust(range.end) }
  }))
}

function outline(nodes: SymbolInfo[]): string[] {
  return nodes.flatMap(node => [node.name, ...outline(node.children ?? [])])
}

class Document {
  dispose = () => {
    this.transport.dispose()
    return this.exit
  }
  transport: Transport
  exit: Promise<number | null>
  busy = false
  version = 0
  text?: string
  diagnostics?: Diagnostic[]
  key: string
  profile: Revision["profile"]
  constructor(rev: Revision) {
    this.key = rev.key
    this.profile = rev.profile
    const child = spawnLean(rev.env, ["lean", "--server", "--plugin=/helpers/Search.so", "--plugin=/helpers/Readability.so",
      "-Dserver.reportDelayMs=0"], {protocol:true})
    this.exit = finished(child)
    this.transport = new Transport(child, (method, params) => {
      if (method === "textDocument/publishDiagnostics" &&
          params.uri === uri && params.version === this.version) {
        this.diagnostics = params.diagnostics
      }
    })
  }

  // A lease covers the barrier AND every unversioned probe. Never advance
  // the version from another call, even between two awaits.
  async load(text: string, signal: AbortSignal) {
    const rpc = this.transport
    if (this.text === text && this.diagnostics) return this.diagnostics
    this.diagnostics = undefined
    const version = ++this.version
    if (version === 1) {
      await rpc.request("initialize", { processId: null, rootUri: "file:///work", capabilities: {} }, signal)
      rpc.notify("initialized", {})
      rpc.notify("textDocument/didOpen", {
        textDocument: { uri, version, languageId: "lean4", text }, dependencyBuildMode: "never"
      })
    } else {
      rpc.notify("textDocument/didChange", {
        textDocument: { uri, version }, contentChanges: [{ text }]
      })
    }
    await rpc.request("textDocument/waitForDiagnostics", { uri, version }, signal)
    const results = this.currentDiagnostics()
    if (!results) throw Error(`Lean did not publish diagnostics for revision ${version}`)
    this.text = text
    return results
  }

  currentDiagnostics() { return this.diagnostics }
}

export class Workers {
  #docs = new Set<Document>()
  #closed = false
  #use<T>(rev: Revision, signal: AbortSignal,
      call: (doc: Document, warm: boolean) => Promise<T>) {
    let selected: Document | undefined
    return capacity.run(signal, () => this.#lease(rev,signal,call,selected), () => {
      for (const d of this.#docs) {
        if (d.busy || d.transport.closed || d.profile !== rev.profile) continue
        if (d.key === rev.key) selected = d
        else void capacity.retire(d.dispose)
      }
      return selected?.dispose
    })
  }
  async #lease<T>(rev: Revision, signal: AbortSignal,
      call: (doc: Document, warm: boolean) => Promise<T>, selected?: Document) {
    signal.throwIfAborted()
    if (this.#closed) throw Error("Lean workers shut down")
    const doc = selected ?? new Document(rev)
    const warm = doc.version !== 0
    if (!warm) {
      this.#docs.add(doc)
      void doc.exit.then(() => {
        capacity.exited(doc.dispose)
        this.#docs.delete(doc)
      })
    }
    doc.busy = true
    try {
      const value = await call(doc, warm)
      signal.throwIfAborted()
      return value
    } catch (e) {
      await doc.dispose()
      throw e
    } finally {
      doc.busy = false
      // Retain one idle document per profile, not one process per proof.
      if ([...this.#docs].some(other => other !== doc && !other.busy &&
          !other.transport.closed && other.profile === rev.profile)) {
        await doc.dispose()
      } else if (doc.transport.closed) await doc.exit
      else capacity.idle(doc.dispose)
    }
  }

  async check(rev: Revision, signal: AbortSignal) {
    const start = performance.now()
    return this.#use(rev, signal, async (doc, warm) => {
      const ds = await doc.load(rev.text, signal)
      const symbols = await doc.transport.request<SymbolInfo[] | null>("textDocument/documentSymbol",
        { textDocument }, signal)
      const diagnostics = diagnosticsFor(rev, ds)
      return { rev: rev.rev, ok: !ds.some(d => d.severity === 1), diagnostics,
        declarations: outline(symbols ?? []), warm, ms: Math.round(performance.now() - start) }
    })
  }

  async simplify(rev: Revision, options: SimplifyOptions, signal: AbortSignal) {
    const start = performance.now()
    return this.#use(rev, signal, async (doc, warm) => {
      const ds = await doc.load(rev.text, signal)
      const diagnostics = diagnosticsFor(rev, ds)
      const ok = !ds.some(d => d.severity === 1)
      const profileImports = profiles[rev.profile]
      const analyze = async (extras: string[] = []) => readability.parse(
        await doc.transport.request("$/leanTools/readability", { textDocument, profileImports, extraImports: extras }, signal))
      // Keep every speculative change and its probes inside this one lease.
      // Failure/abort disposes the document, never leaving a half-loaded edit.
      const { findings, blocked, redundantImports, edits, edited } = ok
        ? await simplifyProofs(rev, options, await analyze(rev.extraImports), async text => {
          const errors = (await doc.load(text, signal)).filter(d => d.severity === 1)
          return errors.length ? errors.map(d => d.range) : analyze()
        })
        : { findings: [], blocked: ["Fix elaboration errors first"], redundantImports: [], edits: [], edited: null }
      const candidate = edited && {
        rev: edited.rev, code: edited.text.slice(edited.prefix.length, -1), edits
      }
      // Keep the selected draft warm, not the last failed trial.
      if (doc.text !== (edited ?? rev).text) await doc.load((edited ?? rev).text, signal)
      return { edited, result: { rev: rev.rev, ok, diagnostics, warm,
        ms: Math.round(performance.now() - start), findings, blocked, redundantImports, candidate } }
    })
  }

  async inspect(rev: Revision, at: Position[], signal: AbortSignal) {
    const lines = rev.text.split("\n").slice(rev.lines, -1)
    const positions = at.map(({ line, character }) => ({ line, character }))
    for (const p of positions) {
      if (lines[p.line] == null || p.character > lines[p.line].length)
        throw Error("Position outside submitted code (zero-based UTF-16)")
    }
    return this.#use(rev, signal, async doc => {
      await doc.load(rev.text, signal)
      const rpc = doc.transport
      return Promise.all(positions.map(async p => {
        const params = { textDocument, position: { ...p, line: p.line + rev.lines } }
        const [goals, term, hover] = await Promise.all([
          rpc.request<{ goals: string[] } | null>("$/lean/plainGoal", params, signal),
          rpc.request<{ goal: string } | null>("$/lean/plainTermGoal", params, signal),
          rpc.request<{ contents: { value: string } } | null>("textDocument/hover", params, signal)
        ])
        return { at: p, goals: goals?.goals ?? null, expected: term?.goal ?? null,
          hover: hover?.contents?.value ?? null }
      }))
    })
  }

  async search(rev: Revision, q: Query, signal: AbortSignal) {
    const offset = q.cursor ?? 0, count = q.count ?? 20
    const params = {textDocument, query:q.query, mode:q.by ?? "name", offset, count}
    return this.#use(rev, signal, async doc => {
      await doc.load(rev.text, signal)
      const { hits, total } = await doc.transport.request<{hits:Hit[];total:number}>(
        "$/leanTools/search",params,signal)
      return { hits, total, next: offset + count < total ? offset + count : null }
    })
  }

  async close() {
    this.#closed = true
    await Promise.all([...this.#docs].map(d => capacity.retire(d.dispose)))
  }
}
