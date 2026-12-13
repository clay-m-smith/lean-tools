import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { addAbortListener, type EventEmitter } from "node:events";
import { TextDecoder } from "node:util";
import { budget } from "./capacity.ts";

type Pending = {
  resolve: (result: any) => void;
  reject: (error: unknown) => void;
  abort: ReturnType<typeof addAbortListener> | undefined;
};

function frame(message: object): string {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

function contentLength(header: Buffer): number {
  let length: number | undefined;
  for (const line of header.toString("latin1", 0, header.length - 4).split("\r\n")) {
    const field = /^([!-9;-~]+):[ \t]*([ -~\t]*)$/.exec(line);
    if (!field) throw new Error("Malformed LSP header");
    if (field[1]!.toLowerCase() !== "content-length") continue;
    const value = field[2]!.trim();
    if (length !== undefined || !/^\d+$/.test(value)) {
      throw new Error("Invalid or duplicate LSP Content-Length");
    }
    length = Number(value);
  }
  if (length === undefined || !Number.isSafeInteger(length) || length === 0) {
    throw new Error("Missing or invalid LSP Content-Length");
  }
  return length;
}

function serverReply(method: string, params: any): object {
  switch (method) {
    case "workspace/configuration":
      return Array.isArray(params?.items)
        ? { result: params.items.map(() => null) }
        : { error: { code: -32602, message: "Expected configuration items" } };
    case "workspace/applyEdit":
      return { result: { applied: false, failureReason: "Read-only client" } };
    case "workspace/workspaceFolders":
    case "window/workDoneProgress/create":
    case "window/showMessageRequest":
      return { result: null };
    default:
      return { error: { code: -32601, message: `Unsupported method: ${method}` } };
  }
}

export class Transport {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #onNotification: (method: string, params: any) => void;
  readonly #pending = new Map<number, Pending>();
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  readonly #detach: (() => void)[] = [];
  #failure: Error | undefined;
  #nextId = 1;
  #stderr: Buffer = Buffer.alloc(0);
  #parts: Buffer[] = [];
  #headerTail = 0;
  #remaining = 0;
  #length = 0;
  #headerBytes = 0;

  constructor(
    child: ChildProcessWithoutNullStreams,
    onNotification: (method: string, params: any) => void,
  ) {
    this.#child = child;
    this.#onNotification = onNotification;
    const { stdin, stdout, stderr } = child;
    for (const source of [child, stdin, stdout, stderr].filter(Boolean) as EventEmitter[]) {
      this.#listen(source, "error", (error: Error) => this.#stop(error));
    }
    const exited = (code: number | null, signal: string | null) =>
      this.#stop(new Error(`Lean server exited (${signal ?? code})`));
    this.#listen(child, "exit", exited);
    this.#listen(child, "close", exited);
    if (!stdin || !stdout || !stderr) {
      this.#stop(new Error("Lean worker did not open its pipes"));
      return;
    }
    this.#listen(stdin, "close", () => this.#stop(new Error("Lean stdin closed")));
    const eof = () => this.#stop(new Error("Lean stdout ended"));
    this.#listen(stdout, "end", eof);
    this.#listen(stdout, "close", eof);
    this.#listen(stderr, "data", (chunk: Buffer) => {
      const limit = 4096;
      this.#stderr = Buffer.concat([
        this.#stderr.subarray(Math.max(0, this.#stderr.length + chunk.length - limit)),
        chunk.subarray(-limit),
      ]);
    });
    this.#listen(stdout, "data", (chunk: Buffer) => {
      try {
        this.#read(chunk);
      } catch (error) {
        this.#stop(error);
      }
    });
    if (child.exitCode !== null || child.signalCode !== null) {
      exited(child.exitCode, child.signalCode);
    } else if (stdin.destroyed || stdout.destroyed || stdout.readableEnded) {
      this.#stop(new Error("Lean server pipes already closed"));
    }
  }

  get closed(): boolean {
    return this.#failure !== undefined;
  }

  request<T = unknown>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted();
      if (this.#failure) throw this.#failure;
      const id = this.#nextId++;
      const data = frame({ id, method, params });
      // Serializing caller-owned params can itself run user code.
      signal?.throwIfAborted();
      if (this.#failure) throw this.#failure;
      const abort = signal && addAbortListener(signal, () => {
        const pending = this.#take(id);
        if (!pending) return;
        pending.reject(signal.reason);
        this.#write(frame({ method: "$/cancelRequest", params: { id } }));
      });
      this.#pending.set(id, { resolve, reject, abort });
      this.#write(data);
    });
  }

  notify(method: string, params: unknown): void {
    if (this.#failure) throw this.#failure;
    this.#write(frame({ method, params }));
    if (this.#failure) throw this.#failure;
  }

  dispose(): void {
    this.#stop(new Error("Lean transport disposed"));
  }

  #listen(source: EventEmitter, event: string, listener: (...args: any[]) => void): void {
    source.on(event, listener);
    this.#detach.push(() => source.off(event, listener));
  }

  #write(data: string): void {
    if (this.closed) return;
    try {
      this.#child.stdin.write(data, "utf8", (error) => {
        if (error) this.#stop(error);
      });
    } catch (error) {
      this.#stop(error);
    }
  }

  #take(id: number): Pending | undefined {
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    pending?.abort?.[Symbol.dispose]();
    return pending;
  }

  #joinParts(): Buffer {
    const data = this.#parts.length === 1 ? this.#parts[0]! : Buffer.concat(this.#parts);
    this.#parts = [];
    return data;
  }

  #read(chunk: Buffer): void {
    while (chunk.length && !this.closed) {
      if (!this.#remaining) {
        // Scan only headers. Carry the last four bytes across chunk boundaries.
        let end = 0;
        do {
          this.#headerTail = (this.#headerTail << 8) | chunk[end++]!;
        } while (end < chunk.length && this.#headerTail !== 0x0d0a0d0a);
        this.#headerBytes += end;
        if (this.#headerBytes > budget().text) throw Error("Lean protocol header exhausted available memory");
        this.#parts.push(chunk.subarray(0, end));
        if (this.#headerTail !== 0x0d0a0d0a) return;
        this.#headerTail = 0;
        this.#headerBytes = 0;
        this.#length = this.#remaining = contentLength(this.#joinParts());
        if (this.#remaining > budget().text) throw Error("Lean protocol response exceeds available memory; narrow the query");
        chunk = chunk.subarray(end);
      } else {
        if (this.#length > budget().text) throw Error("Insufficient memory for Lean protocol response");
        const size = Math.min(chunk.length, this.#remaining);
        this.#parts.push(chunk.subarray(0, size));
        chunk = chunk.subarray(size);
        this.#remaining -= size;
        if (!this.#remaining) {
          this.#receive(JSON.parse(this.#decoder.decode(this.#joinParts())));
        }
      }
    }
  }

  #receive(message: any): void {
    if (message?.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC envelope");
    const { id, method, params, error } = message;
    const hasResult = Object.hasOwn(message, "result");
    const hasError = Object.hasOwn(message, "error");
    if (typeof method === "string" && !hasResult && !hasError) {
      if (id === undefined) {
        this.#onNotification(method, params);
      } else if (typeof id === "string" || Number.isSafeInteger(id)) {
        this.#write(frame({ id, ...serverReply(method, params) }));
      } else {
        throw new Error("Invalid JSON-RPC server request id");
      }
      return;
    }
    if (method !== undefined || hasResult === hasError ||
        !Number.isSafeInteger(id) || id < 1 || id >= this.#nextId) {
      throw new Error("Invalid JSON-RPC response");
    }
    if (hasError && (!Number.isInteger(error?.code) || typeof error.message !== "string")) {
      throw new Error("Invalid JSON-RPC error");
    }
    const pending = this.#take(id);
    if (!pending) return; // A response may race cancellation.
    if (hasError) {
      pending.reject(Object.assign(new Error(error.message), { code: error.code, data: error.data }));
    } else {
      pending.resolve(message.result);
    }
  }

  #stop(cause: unknown): void {
    if (this.closed) return;
    const reason = cause instanceof Error ? cause.message : String(cause);
    const truncated = this.#parts.length || this.#remaining ? " (incomplete LSP frame)" : "";
    const tail = this.#stderr.toString("utf8").trim();
    this.#failure = new Error(`${reason}${truncated}${tail ? `\n${tail}` : ""}`, { cause });
    for (const id of this.#pending.keys()) this.#take(id)!.reject(this.#failure);
    this.#parts = [];
    const { stdin, stdout, stderr } = this.#child;
    // A failed write may still emit an error after its callback or destroy().
    for (const source of [this.#child, stdin, stdout, stderr].filter(Boolean) as EventEmitter[]) {
      source.on("error", ignoreLateError);
    }
    for (const detach of this.#detach.splice(0)) detach();
    stdin?.destroy();
    stdout?.destroy();
    stderr?.destroy();
    if (this.#child.pid && this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill("SIGKILL");
  }
}

function ignoreLateError(): void {}
