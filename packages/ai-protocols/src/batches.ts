import type { Payload } from "./contract.ts"

type Batches = AsyncGenerator<Iterable<Payload>>
type BatchSource = (signal?: AbortSignal) => Batches

// Readers expose individual events. A writer or translator can take the same
// stream in chunks until a caller starts iterating it event by event.
const sources = new WeakMap<AsyncIterable<Payload>, BatchSource>()

export function fromBatches(source: BatchSource): AsyncGenerator<Payload> {
  const events = flatten()
  sources.set(events, async function* (signal) {
    // Advance the original iterator so return() before the first read stays final.
    const next = await events.next()
    if (next.done && next.value) yield* next.value(signal)
  })
  return events

  async function* flatten() {
    if (!sources.delete(events)) return source
    for await (const batch of source()) {
      for (const event of batch) yield event
    }
  }
}

export function batchesOf(events: AsyncIterable<Payload>, signal?: AbortSignal): Batches {
  const source = sources.get(events)
  if (!source) return individual(events)
  sources.delete(events)
  return source(signal)
}

async function* individual(events: AsyncIterable<Payload>) {
  for await (const event of events) yield [event]
}

interface Translator {
  push(event: Payload): Iterable<Payload>
  finished: boolean
  end(): Payload[]
}

export function translateBatches(events: AsyncIterable<Payload>, create: () => Translator) {
  return fromBatches(async function* (signal) {
    const translator = create()
    for await (const batch of batchesOf(events, signal)) {
      yield translate(batch)
      if (translator.finished) return
    }
    yield translator.end()

    function* translate(batch: Iterable<Payload>) {
      for (const event of batch) {
        yield* translator.push(event)
        if (translator.finished) return
      }
    }
  })
}
