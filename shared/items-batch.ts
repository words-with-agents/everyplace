import { MAX_BODY } from "./item-rules.ts"

export const MAX_ITEMS_BATCH = 200
export const MAX_ITEMS_BATCH_BODY = 4 * 1024 * 1024
// A read can return a maximum-length body for every requested id.
export const MAX_ITEM_BODIES = Math.floor(MAX_ITEMS_BATCH_BODY / MAX_BODY)
export const MAX_ITEMS_BATCH_REQUEST_BYTES = 5 * 1024 * 1024

// Keep the original selections alongside their wire representation for ordered results.
export function* itemBatches<Row, Item extends { body: string }>(rows: Row[], serialize: (row: Row) => Item, profile?: string) {
  const encoder = new TextEncoder()
  const envelope = profile === undefined ? {} : { profile }
  const overhead = encoder.encode(JSON.stringify({ ...envelope, items: [] })).length
  let bytes = overhead
  let chars = 0
  let chunk: Row[] = []
  let items: Item[] = []
  for (const row of rows) {
    const item = serialize(row)
    const size = encoder.encode(JSON.stringify(item)).length
    if (items.length && (items.length >= MAX_ITEMS_BATCH || chars + item.body.length > MAX_ITEMS_BATCH_BODY || bytes + 1 + size > MAX_ITEMS_BATCH_REQUEST_BYTES)) {
      yield { chunk, body: { ...envelope, items } }
      chunk = []
      items = []
      bytes = overhead
      chars = 0
    }
    bytes += size + (items.length ? 1 : 0)
    chars += item.body.length
    chunk.push(row)
    items.push(item)
  }
  if (items.length) yield { chunk, body: { ...envelope, items } }
}
