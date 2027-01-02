import type { Readable } from "node:stream"

/** `node:readline` also ends a line at U+2028 and U+2029, which JSON allows unescaped inside a string. */
export async function* lines(input: Readable) {
  let partial: string[] = []
  const join = () => partial.join("").replace(/\r$/, "")
  for await (const chunk of input.setEncoding("utf8") as AsyncIterable<string>) {
    const [tail, ...rest] = chunk.split("\n")
    partial.push(tail)
    for (const next of rest) {
      yield join()
      partial = [next]
    }
  }
  if (partial.some(Boolean)) yield join()
}
