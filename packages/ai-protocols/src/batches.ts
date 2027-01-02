import type { Payload } from "./contract.ts"

/** Synchronous pull cursor over one chunk's events, avoiding intermediate arrays and nested generators. */
export interface LazyBatch {
  next(): Payload | undefined
  checkAbort?(): void
}

export interface BatchStream {
  next(): Promise<LazyBatch | undefined>
  close(): Promise<void>
}

export type BatchSource = (signal?: AbortSignal) => BatchStream

export interface Translator {
  push(event: Payload): Iterable<Payload>
  finished: boolean
  end(): Payload[]
}

type Step =
  | { kind: "translate", create: () => Translator }
  | { kind: "observe", onEvent: (event: Payload) => void }
  | { kind: "untilEnded", shouldSwallow: (error: unknown) => boolean }

type PendingFrame =
  | { kind: "array", stepIndex: number, items: Payload[], index: number, finished: boolean }
  | { kind: "iterable", stepIndex: number, iterator: Iterator<Payload>, finished: boolean }
  | { kind: "stop", stepIndex: number }

const CLAIMED = Symbol("claimed")

interface Node {
  generator: AsyncGenerator<Payload, typeof CLAIMED | void>
  source?: BatchSource
  upstream?: AsyncIterable<Payload>
  step?: Step
  state: "pending" | "direct" | "claimed"
}

// Readers expose individual events. Translators, observers and writers stay lazy
// until a consumer pulls, then fuse unclaimed stages into one flat pipeline.
const nodes = new WeakMap<AsyncIterable<Payload>, Node>()

export function fromSource(source: BatchSource): AsyncGenerator<Payload> {
  return wrapNode({ source })
}

export function translateBatches(events: AsyncIterable<Payload>, create: () => Translator): AsyncGenerator<Payload> {
  return wrapNode({ upstream: events, step: { kind: "translate", create } })
}

export function observeBatches(events: AsyncIterable<Payload>, onEvent: (event: Payload) => void): AsyncGenerator<Payload> {
  return wrapNode({ upstream: events, step: { kind: "observe", onEvent } })
}

export function catchBatches(events: AsyncIterable<Payload>, shouldSwallow: (error: unknown) => boolean): AsyncGenerator<Payload> {
  return wrapNode({ upstream: events, step: { kind: "untilEnded", shouldSwallow } })
}

export function openBatches(events: AsyncIterable<Payload>, signal?: AbortSignal): BatchStream {
  const node = nodes.get(events)
  if (!node || node.state !== "pending") return createIterableBatchStream(events)
  return new PipelineStream(node, signal, false)
}

function wrapNode(spec: { source?: BatchSource, upstream?: AsyncIterable<Payload>, step?: Step }): AsyncGenerator<Payload> {
  const events = flatten()
  const node: Node = { ...spec, generator: events, state: "pending" }
  nodes.set(events, node)
  return events

  async function* flatten(): AsyncGenerator<Payload, typeof CLAIMED | void> {
    if (node.state === "claimed") return CLAIMED
    node.state = "direct"
    nodes.delete(events)
    const stream = new PipelineStream(node, undefined, true)
    try {
      for (;;) {
        const batch = await stream.next()
        if (!batch) break
        for (let event = batch.next(); event !== undefined; event = batch.next()) {
          yield event
        }
      }
    } finally {
      await stream.close()
    }
  }
}

class PipelineStream implements BatchStream {
  #entry: Node
  #signal: AbortSignal | undefined
  #entryAlreadyRunning: boolean
  #initialized = false
  #done = false
  #closed = false
  #steps: Step[] = []
  #source: BatchStream | undefined
  #translators: Array<Translator | undefined> = []
  #lastUntilEnded = -1
  #stoppedAt = -1
  #flushFromStep = -1
  #flushing = false
  #flushIndex = 0
  #swallowedSourceError = false
  #rawBatch: LazyBatch | undefined
  #frames: PendingFrame[] = []
  #cursor: LazyBatch

  constructor(entry: Node, signal: AbortSignal | undefined, entryAlreadyRunning: boolean) {
    this.#entry = entry
    this.#signal = signal
    this.#entryAlreadyRunning = entryAlreadyRunning
    this.#cursor = { next: () => this.#nextEvent() }
  }

  async next(): Promise<LazyBatch | undefined> {
    if (this.#done) return undefined
    if (!this.#initialized) {
      await this.#init()
      if (this.#done) return undefined
    }
    if (this.#flushFromStep !== -1) {
      return this.#runFlush()
    }
    let batch: LazyBatch | undefined
    try {
      batch = await this.#source!.next()
    } catch (error) {
      const swallower = this.#findSwallower(-1, error)
      if (swallower === -1) {
        await this.close()
        throw error
      }
      this.#swallowedSourceError = true
      await this.#closeSource(true)
      this.#flushFromStep = swallower + 1
      return this.#runFlush()
    }
    if (!batch) {
      await this.#closeSource()
      this.#flushFromStep = 0
      return this.#runFlush()
    }
    if (this.#steps.length === 0) return batch
    this.#rawBatch = batch
    return this.#cursor
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#done = true
    this.#rawBatch = undefined
    this.#flushing = false
    while (this.#frames.length > 0) {
      const frame = this.#frames.pop()!
      if (frame.kind === "iterable") frame.iterator.return?.()
    }
    await this.#closeSource(this.#swallowedSourceError)
  }

  async #init(): Promise<void> {
    this.#initialized = true
    if (!this.#entryAlreadyRunning) {
      if (this.#entry.state !== "pending") {
        this.#source = createIterableBatchStream(this.#entry.generator)
        return
      }
      this.#entry.state = "claimed"
      nodes.delete(this.#entry.generator)
      const result = await this.#entry.generator.next()
      if (result.value !== CLAIMED) {
        this.#done = true
        return
      }
    }

    const steps: Step[] = []
    let sourceFactory: BatchSource | undefined
    let fallbackIterable: AsyncIterable<Payload> | undefined
    let upstreamClosed = false
    let cur = this.#entry

    for (;;) {
      if (cur.step) steps.push(cur.step)
      if (cur.source) {
        sourceFactory = cur.source
        break
      }
      const upstream = cur.upstream!
      const up = nodes.get(upstream)
      if (!up || up.state !== "pending") {
        fallbackIterable = upstream
        break
      }
      up.state = "claimed"
      nodes.delete(up.generator)
      const result = await up.generator.next()
      if (result.value !== CLAIMED) {
        upstreamClosed = true
        break
      }
      cur = up
    }

    steps.reverse()
    this.#steps = steps
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!
      if (step.kind === "translate") this.#translators[i] = step.create()
      else if (step.kind === "untilEnded") this.#lastUntilEnded = i
    }
    if (upstreamClosed) {
      this.#flushFromStep = 0
      return
    }
    this.#source = sourceFactory ? sourceFactory(this.#signal) : createIterableBatchStream(fallbackIterable!)
  }

  async #closeSource(swallowError = false): Promise<void> {
    const source = this.#source
    if (!source) return
    this.#source = undefined
    if (!swallowError) {
      await source.close()
      return
    }
    try {
      await source.close()
    } catch (error) {
      if (this.#findSwallower(-1, error) === -1) throw error
    }
  }

  #findSwallower(afterStep: number, error: unknown): number {
    if (this.#signal?.aborted) return -1
    const steps = this.#steps
    for (let i = afterStep + 1; i < steps.length; i++) {
      const step = steps[i]!
      if (step.kind === "untilEnded" && step.shouldSwallow(error)) return i
    }
    return -1
  }

  #markStopped(stepIndex: number): void {
    if (stepIndex > this.#stoppedAt) this.#stoppedAt = stepIndex
  }

  #nextEvent(): Payload | undefined {
    for (;;) {
      if (this.#signal?.aborted) throw this.#signal.reason
      this.#rawBatch?.checkAbort?.()

      if (this.#frames.length > 0) {
        const frame = this.#frames[this.#frames.length - 1]!
        if (this.#stoppedAt > frame.stepIndex) {
          this.#frames.pop()
          if (frame.kind === "iterable") frame.iterator.return?.()
          continue
        }
        if (frame.kind === "stop") {
          this.#frames.pop()
          this.#markStopped(frame.stepIndex)
          continue
        }
        if (frame.kind === "array") {
          if (frame.index >= frame.items.length) {
            this.#frames.pop()
            if (frame.finished) this.#markStopped(frame.stepIndex)
            continue
          }
          const item = frame.items[frame.index++]!
          if (frame.index >= frame.items.length && !frame.finished) {
            this.#frames.pop()
          }
          const out = this.#advance(frame.stepIndex + 1, item)
          if (out !== undefined) return out
          continue
        }
        let result: IteratorResult<Payload>
        if (this.#lastUntilEnded > frame.stepIndex) {
          try {
            result = frame.iterator.next()
          } catch (error) {
            this.#frames.pop()
            const swallower = this.#findSwallower(frame.stepIndex, error)
            if (swallower === -1) throw error
            this.#markStopped(swallower)
            continue
          }
        } else {
          result = frame.iterator.next()
        }
        if (result.done) {
          this.#frames.pop()
          if (frame.finished || this.#translators[frame.stepIndex]?.finished) {
            this.#markStopped(frame.stepIndex)
          }
          continue
        }
        const out = this.#advance(frame.stepIndex + 1, result.value)
        if (out !== undefined) return out
        continue
      }

      if (this.#flushing) {
        const steps = this.#steps
        while (this.#flushIndex < steps.length) {
          const i = this.#flushIndex++
          if (this.#stoppedAt >= i) continue
          const step = steps[i]!
          if (step.kind !== "translate") continue
          const translator = this.#translators[i]!
          if (translator.finished) continue
          let tail: Payload[]
          if (this.#lastUntilEnded > i) {
            try {
              tail = translator.end()
            } catch (error) {
              const swallower = this.#findSwallower(i, error)
              if (swallower === -1) throw error
              this.#markStopped(swallower)
              continue
            }
          } else {
            tail = translator.end()
          }
          if (tail.length === 0) continue
          if (tail.length > 1) {
            this.#frames.push({ kind: "array", stepIndex: i, items: tail, index: 1, finished: false })
          }
          const produced = this.#advance(i + 1, tail[0]!)
          if (produced !== undefined) return produced
          break
        }
        if (this.#frames.length > 0 || this.#flushIndex < steps.length) continue
        this.#flushing = false
        return undefined
      }

      if (this.#stoppedAt !== -1) {
        this.#rawBatch = undefined
        this.#flushFromStep = this.#stoppedAt + 1
        return undefined
      }

      const rawBatch = this.#rawBatch
      if (!rawBatch) return undefined

      let input: Payload | undefined
      try {
        input = rawBatch.next()
      } catch (error) {
        const swallower = this.#findSwallower(-1, error)
        if (swallower === -1) throw error
        this.#swallowedSourceError = true
        this.#rawBatch = undefined
        this.#flushFromStep = swallower + 1
        return undefined
      }
      if (input === undefined) {
        this.#rawBatch = undefined
        return undefined
      }
      const out = this.#advance(0, input)
      if (out !== undefined) return out
    }
  }

  #advance(stepIndex: number, event: Payload): Payload | undefined {
    const steps = this.#steps
    for (let i = stepIndex; i < steps.length; i++) {
      const step = steps[i]!
      if (step.kind === "untilEnded") continue
      if (step.kind === "observe") {
        if (this.#lastUntilEnded > i) {
          try {
            step.onEvent(event)
          } catch (error) {
            const swallower = this.#findSwallower(i, error)
            if (swallower === -1) throw error
            this.#markStopped(swallower)
            return undefined
          }
        } else {
          step.onEvent(event)
        }
        continue
      }
      const translator = this.#translators[i]!
      let emitted: Iterable<Payload>
      if (this.#lastUntilEnded > i) {
        try {
          emitted = translator.push(event)
        } catch (error) {
          const swallower = this.#findSwallower(i, error)
          if (swallower === -1) throw error
          this.#markStopped(swallower)
          return undefined
        }
      } else {
        emitted = translator.push(event)
      }
      const finished = translator.finished
      if (Array.isArray(emitted)) {
        const len = emitted.length
        if (len === 0) {
          if (finished) this.#markStopped(i)
          return undefined
        }
        event = emitted[0]!
        if (len > 1) {
          this.#frames.push({ kind: "array", stepIndex: i, items: emitted, index: 1, finished })
        } else if (finished) {
          this.#frames.push({ kind: "stop", stepIndex: i })
        }
        continue
      }
      const iterator = emitted[Symbol.iterator]()
      let first: IteratorResult<Payload>
      if (this.#lastUntilEnded > i) {
        try {
          first = iterator.next()
        } catch (error) {
          const swallower = this.#findSwallower(i, error)
          if (swallower === -1) throw error
          this.#markStopped(swallower)
          return undefined
        }
      } else {
        first = iterator.next()
      }
      if (first.done) {
        if (finished || translator.finished) this.#markStopped(i)
        return undefined
      }
      this.#frames.push({ kind: "iterable", stepIndex: i, iterator, finished })
      event = first.value
    }
    return event
  }

  async #runFlush(): Promise<LazyBatch | undefined> {
    await this.#closeSource(this.#swallowedSourceError)
    const startStep = this.#flushFromStep
    this.#flushFromStep = -1
    this.#done = true
    this.#rawBatch = undefined
    if (startStep >= this.#steps.length) return undefined
    this.#flushing = true
    this.#flushIndex = startStep
    return this.#cursor
  }
}

function createIterableBatchStream(events: AsyncIterable<Payload>): BatchStream {
  let iterator: AsyncIterator<Payload> | undefined
  let done = false
  let closed = false
  let pending = false
  let current: Payload | undefined

  const cursor: LazyBatch = {
    next(): Payload | undefined {
      const event = current
      current = undefined
      return event
    },
  }

  return {
    async next(): Promise<LazyBatch | undefined> {
      if (done) return undefined
      if (!iterator) iterator = events[Symbol.asyncIterator]()
      pending = true
      let result: IteratorResult<Payload>
      try {
        result = await iterator.next()
      } catch (error) {
        done = true
        throw error
      } finally {
        pending = false
      }
      if (result.done) {
        done = true
        return undefined
      }
      current = result.value
      return cursor
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      if (!iterator || done) return
      done = true
      if (pending) iterator.return?.()?.catch(() => {})
      else await iterator.return?.()
    },
  }
}
