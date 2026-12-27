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

const CLAIMED = Symbol("claimed")

interface Gate {
  stepIndex: number
  generator: AsyncGenerator<Payload, typeof CLAIMED | void>
}

interface Pipeline {
  source: BatchSource
  steps: Step[]
  gates: Gate[]
}

// Readers expose individual events. Translators, observers and writers compose
// synchronously into one flat pipeline until a caller starts iterating event by event.
const pipelines = new WeakMap<AsyncIterable<Payload>, Pipeline>()

export function fromSource(source: BatchSource): AsyncGenerator<Payload> {
  return wrapPipeline({ source, steps: [], gates: [] })
}

export function translateBatches(events: AsyncIterable<Payload>, create: () => Translator): AsyncGenerator<Payload> {
  return addStep(events, { kind: "translate", create })
}

export function observeBatches(events: AsyncIterable<Payload>, onEvent: (event: Payload) => void): AsyncGenerator<Payload> {
  return addStep(events, { kind: "observe", onEvent })
}

export function catchBatches(events: AsyncIterable<Payload>, shouldSwallow: (error: unknown) => boolean): AsyncGenerator<Payload> {
  return addStep(events, { kind: "untilEnded", shouldSwallow })
}

export function openBatches(events: AsyncIterable<Payload>, signal?: AbortSignal): BatchStream {
  const pipeline = pipelines.get(events)
  if (!pipeline) return createIterableBatchStream(events)
  pipelines.delete(events)
  return new PipelineStream(pipeline, signal)
}

function addStep(events: AsyncIterable<Payload>, step: Step): AsyncGenerator<Payload> {
  const existing = pipelines.get(events)
  if (existing) {
    pipelines.delete(events)
    existing.steps.push(step)
    return wrapPipeline(existing)
  }
  return wrapPipeline({
    source: () => createIterableBatchStream(events),
    steps: [step],
    gates: [],
  })
}

function wrapPipeline(pipeline: Pipeline): AsyncGenerator<Payload> {
  const stepIndex = pipeline.steps.length
  const events = flatten()
  pipeline.gates.push({ stepIndex, generator: events })
  pipelines.set(events, pipeline)
  return events

  async function* flatten(): AsyncGenerator<Payload, typeof CLAIMED | void> {
    if (!pipelines.delete(events)) return CLAIMED
    // Running directly via event-by-event iteration; remove our own gate.
    pipeline.gates.pop()
    const stream = new PipelineStream(pipeline, undefined)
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
  #pipeline: Pipeline
  #signal: AbortSignal | undefined
  #initialized = false
  #done = false
  #closed = false
  #source: BatchStream | undefined
  #translators: Array<Translator | undefined> = []
  #lastUntilEnded = -1
  #stoppedAt = -1
  #flushFromStep = -1
  #rawBatch: LazyBatch | undefined
  #out: Payload[] = []
  #outHead = 0
  #cursor: LazyBatch

  constructor(pipeline: Pipeline, signal: AbortSignal | undefined) {
    this.#pipeline = pipeline
    this.#signal = signal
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
      await this.#closeSource()
      this.#flushFromStep = swallower + 1
      return this.#runFlush()
    }
    if (!batch) {
      await this.#closeSource()
      this.#flushFromStep = 0
      return this.#runFlush()
    }
    if (this.#pipeline.steps.length === 0) return batch
    this.#rawBatch = batch
    return this.#cursor
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#done = true
    this.#rawBatch = undefined
    this.#out.length = 0
    this.#outHead = 0
    await this.#closeSource()
  }

  async #init(): Promise<void> {
    this.#initialized = true
    const { gates, steps } = this.#pipeline
    let closedAt = -1
    // Advance wrapped iterators from outermost to innermost so return() before first read stays final.
    for (let i = gates.length - 1; i >= 0; i--) {
      const gate = gates[i]!
      const result = await gate.generator.next()
      if (result.value !== CLAIMED) {
        closedAt = gate.stepIndex
        if (closedAt === steps.length) {
          this.#done = true
          return
        }
        break
      }
    }
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!
      if (step.kind === "translate") this.#translators[i] = step.create()
      else if (step.kind === "untilEnded") this.#lastUntilEnded = i
    }
    if (closedAt !== -1) {
      this.#flushFromStep = closedAt
      return
    }
    this.#source = this.#pipeline.source(this.#signal)
  }

  async #closeSource(): Promise<void> {
    const source = this.#source
    if (!source) return
    this.#source = undefined
    await source.close()
  }

  #findSwallower(afterStep: number, error: unknown): number {
    if (this.#signal?.aborted) return -1
    const steps = this.#pipeline.steps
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
    if (this.#outHead < this.#out.length) {
      if (this.#signal?.aborted) throw this.#signal.reason
      this.#rawBatch?.checkAbort?.()
      const event = this.#out[this.#outHead++]!
      if (this.#outHead === this.#out.length) {
        this.#out.length = 0
        this.#outHead = 0
      }
      return event
    }
    const rawBatch = this.#rawBatch
    if (!rawBatch) return undefined
    while (this.#out.length === 0) {
      if (this.#stoppedAt !== -1) {
        this.#rawBatch = undefined
        this.#flushFromStep = this.#stoppedAt + 1
        return undefined
      }
      let input: Payload | undefined
      try {
        input = rawBatch.next()
      } catch (error) {
        const swallower = this.#findSwallower(-1, error)
        if (swallower === -1) throw error
        this.#rawBatch = undefined
        this.#flushFromStep = swallower + 1
        return undefined
      }
      if (input === undefined) {
        this.#rawBatch = undefined
        return undefined
      }
      this.#pushFrom(0, input)
      if (this.#stoppedAt !== -1) {
        this.#rawBatch = undefined
        this.#flushFromStep = this.#stoppedAt + 1
      }
    }
    const first = this.#out[0]!
    if (this.#out.length === 1) {
      this.#out.length = 0
      this.#outHead = 0
    } else {
      this.#outHead = 1
    }
    return first
  }

  #pushFrom(stepIndex: number, event: Payload): void {
    const steps = this.#pipeline.steps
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
            return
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
          return
        }
      } else {
        emitted = translator.push(event)
      }
      const finished = translator.finished
      if (Array.isArray(emitted)) {
        const len = emitted.length
        if (len === 0) {
          if (finished) this.#markStopped(i)
          return
        }
        if (len === 1) {
          event = emitted[0]!
          if (finished) {
            this.#pushFrom(i + 1, event)
            this.#markStopped(i)
            return
          }
          continue
        }
        for (let j = 0; j < len; j++) {
          this.#pushFrom(i + 1, emitted[j]!)
          if (this.#stoppedAt > i) return
        }
        if (finished) this.#markStopped(i)
        return
      }
      for (const item of emitted) {
        this.#pushFrom(i + 1, item)
        if (this.#stoppedAt > i) return
      }
      if (finished) this.#markStopped(i)
      return
    }
    this.#out.push(event)
  }

  async #runFlush(): Promise<LazyBatch | undefined> {
    await this.#closeSource()
    const startStep = this.#flushFromStep
    this.#flushFromStep = -1
    this.#done = true
    const steps = this.#pipeline.steps
    for (let i = startStep; i < steps.length; i++) {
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
          i = swallower
          continue
        }
      } else {
        tail = translator.end()
      }
      for (let j = 0; j < tail.length; j++) {
        this.#pushFrom(i + 1, tail[j]!)
        if (this.#stoppedAt > i) break
      }
    }
    if (this.#out.length === 0) return undefined
    this.#rawBatch = undefined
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
