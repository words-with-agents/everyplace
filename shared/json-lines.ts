/**
 * Read newline-delimited JSON. `node:readline` also ends a line at U+2028 and
 * U+2029, which JSON allows unescaped inside a string, so it cuts valid frames.
 */
import { EventEmitter, on } from "node:events"
import type { Readable } from "node:stream"
import { StringDecoder } from "node:string_decoder"

class JsonLines extends EventEmitter<{ line: [line: string], close: [], error: [error: Error] }> {
  #input: Readable
  #decoder = new StringDecoder("utf8")
  #partial: string[] = []
  #closed = false

  constructor(input: Readable) {
    super()
    this.#input = input
    input.on("data", this.#read).on("end", this.#end).on("error", this.#fail)
    input.resume()
  }

  #emitLine(tail: string) {
    this.#partial.push(tail)
    const line = this.#partial.join("")
    this.#partial = []
    this.emit("line", line.endsWith("\r") ? line.slice(0, -1) : line)
  }

  #read = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : this.#decoder.write(chunk)
    let start = 0
    for (let end = text.indexOf("\n"); end !== -1 && !this.#closed; end = text.indexOf("\n", start)) {
      this.#emitLine(text.slice(start, end))
      start = end + 1
    }
    if (start < text.length) this.#partial.push(text.slice(start))
  }

  #end = () => {
    const tail = this.#decoder.end()
    if (tail || this.#partial.length) this.#emitLine(tail)
    this.close()
  }

  #fail = (error: Error) => { this.emit("error", error) }

  /** Stops reading and leaves the input paused, not destroyed. */
  close() {
    if (this.#closed) return
    this.#closed = true
    this.#input.off("data", this.#read).off("end", this.#end).off("error", this.#fail)
    this.#input.pause()
    this.emit("close")
  }

  // `on` calls these to hold the input back while a `for await` loop is behind.
  pause() { if (!this.#closed) this.#input.pause() }
  resume() { if (!this.#closed) this.#input.resume() }

  [Symbol.asyncIterator]() {
    // Listen now, not at the first `next()`, so no line is missed.
    const events = on(this, "line", { close: ["close"], highWaterMark: 1024 })
    const close = () => this.close()
    return (async function* () {
      try {
        for await (const [line] of events) {
          if (typeof line !== "string") throw new TypeError("Expected a string from the line event")
          yield line
        }
      }
      finally {
        close()
      }
    })()
  }
}

/** Emits `line`, `error` and `close` like `node:readline`, or read it with `for await`. */
export const jsonLines = (input: Readable) => new JsonLines(input)
