#!/usr/bin/env node
// Stdio MCP adapter for the Lean tools. One LeanService per process, bound to
// one operator-approved canonical project. Newline-delimited JSON-RPC 2.0.
import { realpathSync, statSync } from "node:fs"
import { isAbsolute } from "node:path"
import { z } from "zod"
import { LeanService } from "./service.ts"
import { text as str } from "./bundle-schema.ts"
import { challenge as challengeSchema, specs } from "./tools.ts"

const MAX_FRAME = 16 << 20            // bytes per inbound JSON-RPC line
const MAX_SESSION_BYTES = 32 << 20    // total tools/call frame bytes per process
const MAX_SESSION_CALLS = 256         // total tools/call requests per process
const MAX_POSITIONS = 32             // three concurrent Lean RPCs per position
const MAX_INFLIGHT = 8                // concurrent tools/call requests
const MAX_CHALLENGE_ENV = 1 << 20
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]
const KERNELS = ["leanchecker", "lean4lean"]

type Name = keyof typeof specs
type Id = string | number

function fail(message: string): never {
  process.stderr.write(`lean-tools-mcp: ${message}\n`)
  process.exit(2)
}

// ---- startup configuration -------------------------------------------------
if (process.env.LEAN_MCP_APPROVE !== "1") fail("LEAN_MCP_APPROVE=1 is required to expose Lean tools")
// An explicit pin always wins, even if invalid. Never fall back to a broader
// scope, or accept a client-provided root, PWD or initialization hint.
const exact = process.env.LEAN_MCP_PROJECT
const projectsRoot = exact === undefined ? process.env.LEAN_MCP_PROJECTS_ROOT : undefined
if (exact === undefined && !projectsRoot) fail("Set LEAN_MCP_PROJECT or LEAN_MCP_PROJECTS_ROOT")
const project = exact ?? process.cwd()

function directoryIdentity(path: string) {
  if (!isAbsolute(path) || path === "/" || path.includes("\\") || realpathSync.native(path) !== path)
    throw Error("Expected a canonical non-root POSIX directory")
  const st = statSync(path, {bigint:true})
  if (!st.isDirectory()) throw Error("Expected a directory")
  return `${st.dev}:${st.ino}`
}

function identity() {
  const pinnedProject = directoryIdentity(project)
  if (projectsRoot === undefined) return pinnedProject
  const parent = directoryIdentity(projectsRoot)
  if (!project.startsWith(projectsRoot + "/") || realpathSync.native(".") !== project)
    throw Error("Working directory outside approved projects root")
  return `${parent}/${pinnedProject}`
}
let pinned: string
try { pinned = identity() } catch {
  fail(exact === undefined ? "Launch inside a canonical non-root LEAN_MCP_PROJECTS_ROOT directory" :
    "LEAN_MCP_PROJECT must be an existing canonical non-root directory")
}

const configured = z.strictObject({ ...challengeSchema.shape, id: str.trim().min(1).max(120).refine(id=>id !== "__proto__"), code:str.min(1), targets:str.min(1).array().min(1).refine(xs=>new Set(xs).size === xs.length) })
type Configured = z.infer<typeof configured>
let owner: Configured | undefined
const rawChallenge = process.env.LEAN_MCP_CHALLENGE
if (rawChallenge !== undefined) {
  if (Buffer.byteLength(rawChallenge) > MAX_CHALLENGE_ENV) fail("LEAN_MCP_CHALLENGE is too large")
  let value: unknown
  try { value = JSON.parse(rawChallenge) } catch { fail("LEAN_MCP_CHALLENGE is not valid JSON") }
  const parsed = configured.safeParse(value)
  if (!parsed.success) fail("LEAN_MCP_CHALLENGE must be one strict {id,code,targets,profile?,imports?,publish?} object")
  owner = parsed.data
}
const challenges: Record<string, z.infer<typeof challengeSchema>> = {}
if (owner) { const { id, ...spec } = owner; Object.defineProperty(challenges, id, { value: spec, enumerable: true }) }

let service: LeanService
try { service = new LeanService(project, challenges) } catch { fail("Could not open the Lean project") }

// ---- error sanitizing ------------------------------------------------------
const secrets = [project, process.env.HOME, owner && !owner.publish ? owner.code : undefined]
  .filter((s): s is string => !!s && s.length >= 4).sort((a, b) => b.length - a.length)
function safe(error: unknown): string {
  if (error instanceof z.ZodError)
    return "Invalid arguments: " + error.issues.slice(0, 8).map(i =>
      `${i.path.map(String).join(".") || "(root)"}: ${i.code}`).join("; ")
  if (!(error instanceof Error)) return "Internal error"
  if (error.name === "AbortError" || error.name === "TimeoutError") return "Lean call cancelled"
  let message = (error.message.split("\n")[0] ?? "").replace(/[\u0000-\u001f\u007f]/g, " ")
  for (const s of secrets) message = message.split(s).join("<redacted>")
  if (/\/(home|root|tmp|proc|etc|usr|var|nix)\//.test(message)) return "Lean tool failed"
  return message.slice(0, 300) || "Lean tool failed"
}

// ---- output framing with backpressure -------------------------------------
let broken = false
const out = process.stdout
out.on("error", () => { broken = true; void shutdown(1) })
function send(message: object) {
  if (broken) return
  // pause() cannot stop the rest of a chunk already in the data handler.
  if (out.writableLength > MAX_FRAME) { broken = true; void shutdown(1); return }
  const ok = out.write(JSON.stringify(message) + "\n")
  if (!ok && !process.stdin.isPaused()) {
    process.stdin.pause()
    out.once("drain", () => { if (!closing) process.stdin.resume() })
  }
}
const reply = (id: Id, result: object) => send({ jsonrpc: "2.0", id, result })
const error = (id: Id | null, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } })

// ---- tools -----------------------------------------------------------------
// Caller-facing schemas omit operator-only fields. Keep the full refinements
// in prepare(), including the constraints that depend on injected values.
function schema(name: Name) {
  const input = z.toJSONSchema(specs[name].input, { io: "input" })
  if (name === "verify" || name === "export_bundle") delete input.properties?.challenge
  if (name === "inspect" && input.properties?.at && typeof input.properties.at === "object")
    input.properties.at.maxItems = MAX_POSITIONS
  // Some model providers reject composition keywords at the tool root.
  delete input.allOf
  return input
}
const tools = (Object.keys(specs) as Name[]).map(name => ({
  name: `lean_${name}`,
  description: name === "verify" ? "Audit rev OR code. Choose targets or against (original receipt), or omit both for the configured owner challenge if present. order requires against." :
    name === "export_bundle" ? "Export a receipt, rev or code as lean-bundle/v1. For rev/code omit targets to apply the configured owner challenge. Replay separately for a fresh verdict." :
    specs[name].description,
  inputSchema: schema(name),
  outputSchema: { type: "object", additionalProperties: false, required: ["result", "dischargesEmpiricalClaim"],
    properties: { result: z.toJSONSchema(specs[name].output, { io: "output", unrepresentable: "any" }),
      dischargesEmpiricalClaim: { const: false } } }
}))
const byName = new Map(tools.map(t => [t.name, t.name.slice(5) as Name]))
const plain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype

function prepare(name: Name, args: Record<string, unknown>) {
  if (Object.hasOwn(args, "challenge")) throw Error("Challenges are configured by the server operator, not the caller")
  if (name === "inspect" && Array.isArray(args.at) && args.at.length > MAX_POSITIONS)
    throw Error(`Inspect at most ${MAX_POSITIONS} positions per call`)
  const input = { ...args }
  if (owner && (name === "verify" || name === "export_bundle") &&
      input.targets === undefined && input.against === undefined && input.receipt === undefined)
    input.challenge = owner.id
  return specs[name].input.parse(input)
}

const dual = (kernels: readonly string[]) => KERNELS.every(k => kernels.includes(k))
function guard(name: Name, result: any) {
  const deny = () => { throw Error("Verified status lacks dual-kernel evidence for the configured owner challenge") }
  if (name === "verify" || name === "present") {
    const e = name === "verify" ? result : result.evidence
    if ((e.status === "verified" || result.status === "verified") && (!owner || !e.challenge || !dual(e.kernels))) deny()
  } else if (name === "export_bundle") {
    const e = result.evidence
    if (e.status === "verified" && (!owner || e.challenge?.id !== owner.id || !dual(e.kernels))) deny()
  } else if (name === "verify_bundle") {
    if (result.status === "verified" && (!owner || result.challenge !== "trusted" || !dual(result.kernels))) deny()
    if (result.challenge === "embedded" && result.status !== "audited") deny()
  }
  return result
}

let calls = 0, bytes = 0, poisoned = false
const inflight = new Map<Id, AbortController>()
const running = new Set<Promise<void>>()

async function call(id: Id, params: unknown, size: number) {
  const controller = new AbortController()
  inflight.set(id, controller)
  // A cancelled request gets no response (MCP cancellation semantics).
  const respond = (result: object) => { if (!controller.signal.aborted) reply(id, result) }
  try {
    if (!plain(params) || typeof params.name !== "string") throw new RpcError(-32602, "Invalid tools/call params")
    const name = byName.get(params.name)
    if (!name) throw new RpcError(-32602, "Unknown tool")
    const args = params.arguments ?? {}
    if (!plain(args)) throw Error("Arguments must be a JSON object")
    if (poisoned) throw Error("Project identity changed; restart the server")
    if (++calls > MAX_SESSION_CALLS || (bytes += size) > MAX_SESSION_BYTES)
      throw Error("Session budget exhausted; restart the server")
    const input = prepare(name, args)
    check()
    const raw = await (service[name] as (i: unknown, s: AbortSignal) => Promise<unknown>)(input, controller.signal)
    controller.signal.throwIfAborted()
    check()
    const result = guard(name, specs[name].output.parse(raw))
    const structured = { result, dischargesEmpiricalClaim: false as const }
    const text = JSON.stringify(structured)
    if (Buffer.byteLength(text) > MAX_FRAME) throw Error("Lean result too large")
    respond({ content: [{ type: "text", text }], structuredContent: structured })
  } catch (e) {
    if (e instanceof RpcError) { if (!controller.signal.aborted) error(id, e.code, e.message) }
    else respond({ content: [{ type: "text", text: safe(e) }], isError: true })
  } finally {
    inflight.delete(id)
  }
}
function check() {
  let now: string | undefined
  try { now = identity() } catch {}
  if (now !== pinned) { poisoned = true; throw Error("Project identity changed; restart the server") }
}
class RpcError extends Error { code: number; constructor(code: number, message: string) { super(message); this.code = code } }

// ---- dispatch --------------------------------------------------------------
let initialized = false
function dispatch(line: string, size: number) {
  let msg: any
  try { msg = JSON.parse(line) } catch { return error(null, -32700, "Parse error") }
  if (Array.isArray(msg)) return error(null, -32600, "Batching is not supported")
  if (!plain(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return plain(msg) && msg.method === undefined && ("result" in msg || "error" in msg) ? undefined
      : error(null, -32600, "Invalid request")
  const hasId = Object.hasOwn(msg, "id")
  const id = msg.id as Id
  if (hasId && !((typeof id === "string" && id.length <= 256) || Number.isSafeInteger(id)))
    return error(null, -32600, "Invalid request id")
  if (msg.params !== undefined && !plain(msg.params)) return hasId ? error(id, -32602, "Invalid params") : undefined
  if (!hasId) {
    if (msg.method === "notifications/cancelled") {
      inflight.get((msg.params as any)?.requestId)?.abort()
    }
    return
  }
  if (inflight.has(id)) return error(id, -32600, "Duplicate request id")
  switch (msg.method) {
    case "initialize": {
      if (initialized) return error(id, -32600, "Already initialized")
      const requested = (msg.params as any)?.protocolVersion
      if (typeof requested !== "string") return error(id, -32602, "Missing protocolVersion")
      initialized = true
      return reply(id, { protocolVersion: VERSIONS.includes(requested) ? requested : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "lean-tools", version: "0.1.0" },
        instructions: "Sandboxed Lean 4.36 for one operator-approved project. check → inspect/search/simplify → verify → present; export_bundle → verify_bundle. Results never discharge empirical claims." })
    }
    case "ping": return reply(id, {})
  }
  if (!initialized) return error(id, -32002, "Server not initialized")
  switch (msg.method) {
    case "tools/list": return reply(id, { tools })
    case "tools/call": {
      if (closing) return error(id, -32000, "Server shutting down")
      if (inflight.size >= MAX_INFLIGHT) return error(id, -32000, "Server busy")
      const task = call(id, msg.params, size)
      running.add(task)
      void task.finally(() => running.delete(task))
      return
    }
    default: return error(id, -32601, "Method not found")
  }
}

// ---- input framing ---------------------------------------------------------
const decoder = new TextDecoder("utf-8", { fatal: true })
let chunks: Buffer[] = [], pending = 0, discarding = false
function frame(buf: Buffer) {
  let line: string
  try { line = decoder.decode(buf) } catch { return error(null, -32700, "Parse error") }
  if (line.endsWith("\r")) line = line.slice(0, -1)
  if (line.trim()) dispatch(line, buf.length)
}
process.stdin.on("data", (chunk: Buffer) => {
  let start = 0
  for (let nl = chunk.indexOf(10); nl !== -1 && !closing; nl = chunk.indexOf(10, start)) {
    const part = chunk.subarray(start, nl)
    start = nl + 1
    if (discarding) { discarding = false; chunks = []; pending = 0; continue }
    if (pending + part.length > MAX_FRAME) { chunks = []; pending = 0; error(null, -32600, "Frame too large"); continue }
    frame(chunks.length ? Buffer.concat([...chunks, part]) : part)
    chunks = []; pending = 0
  }
  if (closing || start >= chunk.length) return
  const rest = chunk.subarray(start)
  if (discarding) return
  if (pending + rest.length > MAX_FRAME) {
    chunks = []; pending = 0; discarding = true
    return error(null, -32600, "Frame too large")
  }
  chunks.push(Buffer.from(rest)); pending += rest.length
})

// ---- teardown --------------------------------------------------------------
let closing = false
let finished: Promise<void> | undefined
function shutdown(code: number): Promise<void> {
  return finished ??= (async () => {
    closing = true
    process.stdin.pause()
    for (const c of inflight.values()) c.abort()
    await Promise.allSettled([...running])
    await service.close().catch(() => { code = 1 })
    if (!broken && out.writableLength > 0)
      await new Promise<void>(resolve => {
        const timeout = setTimeout(() => process.exit(1), 2000)
        const done = () => { clearTimeout(timeout); resolve() }
        out.once("error", done)
        out.write("", done)
      })
    process.exit(code)
  })()
}
process.stdin.on("end", () => {
  if (pending && !discarding) frame(Buffer.concat(chunks))
  void shutdown(0)
})
process.stdin.on("error", () => void shutdown(1))
process.on("SIGTERM", () => void shutdown(0))
process.on("SIGHUP", () => void shutdown(0))
process.on("SIGINT", () => void shutdown(0))
process.on("SIGPIPE", () => { broken = true; void shutdown(1) })
