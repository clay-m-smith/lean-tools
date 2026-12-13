import { availableParallelism, freemem } from "node:os"
import { getHeapStatistics } from "node:v8"
import { constants as buffer } from "node:buffer"
import { addAbortListener } from "node:events"

// Reserve space for the OpenCode host, mapped libraries and filesystem cache.
// The measured LSP pair has a much larger file-backed RSS/virtual address
// space than its writable heap. Limit the *private* tree, not mapped oleans.
const available = () => process.availableMemory?.() ?? freemem()
const initial = available()
// In the V2 runtime reading V8's full heap statistics on every LSP chunk
// forces expensive heap scans. Capture the ceiling once; sample live usage.
const heapLimit = getHeapStatistics().heap_size_limit
const slots = Math.max(2, Math.min(availableParallelism(), Math.floor(initial / 2 ** 32)))
export function budget() {
  const share = Math.floor(Math.min(initial, available()) / slots)
  const headroom = Math.max(0, heapLimit - process.memoryUsage().heapUsed)
  return {
    privateBytes: Math.floor(share / 2),
    // /tmp, /work, /dev/shm together use at most another quarter.
    scratch: Math.floor(share / 12),
    // Account for the byte buffer, decoded string and parsed representation.
    text: Math.min(buffer.MAX_STRING_LENGTH, Math.floor(Math.min(share,headroom / slots) / 4))
  }
}

// Shared by the sessions of a loaded plugin. Never launch a process per
// pending Promise. An idle worker can be reclaimed without invalidating its
// immutable revisions, which are always reloadable on another worker.
export class Capacity {
  readonly limit: number
  #used = 0
  #queue = new Set<() => void>()
  #idle = new Set<Dispose>()
  #retiring = new Map<Dispose, Promise<unknown>>()

  constructor(limit = slots) { this.limit = limit }

  idle(dispose: Dispose) { this.#idle.add(dispose) }
  // A session can close (or change imports) without a new admission. Count
  // the exiting worker until reaped, but reclaim its slot before evicting
  // another session's live document. Busy workers already own a used slot.
  retire(dispose: Dispose) {
    const exit = this.#retiring.get(dispose) ?? dispose()
    if (this.#idle.delete(dispose)) this.#retiring.set(dispose, exit)
    return exit
  }
  exited(dispose: Dispose) {
    this.#idle.delete(dispose)
    this.#retiring.delete(dispose)
  }

  async run<T>(signal: AbortSignal, task: () => Promise<T>, select?: () => Dispose | undefined) {
    signal.throwIfAborted()
    if (this.#used < this.limit) this.#used++
    else await new Promise<void>((resolve,reject)=>{
      const start = () => {
        this.#queue.delete(start)
        abort[Symbol.dispose]()
        resolve()
      }
      const cancel = () => {
        this.#queue.delete(start)
        reject(signal.reason)
      }
      this.#queue.add(start)
      const abort = addAbortListener(signal,cancel)
    })
    try {
      signal.throwIfAborted()
      // Select and claim an idle document synchronously, or reserve this
      // slot through the entire eviction (including snapshot cleanup).
      const match = select?.()
      if (match) this.#idle.delete(match)
      else if (this.#retiring.size + this.#idle.size + this.#used > this.limit) {
        const retiring = this.#retiring.entries().next().value
        if (retiring) {
          this.#retiring.delete(retiring[0]) // exactly one admission awaits this slot
          await retiring[1]
        } else {
          const dispose = this.#idle.values().next().value!
          this.#idle.delete(dispose)
          await dispose()
        }
        signal.throwIfAborted()
      }
      const result = await task()
      signal.throwIfAborted()
      return result
    } finally {
      const next = this.#queue.values().next().value
      if (next) next()
      else this.#used--
    }
  }
}

type Dispose = () => Promise<unknown>
export const capacity = new Capacity()
