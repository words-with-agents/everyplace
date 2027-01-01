import assert from "node:assert/strict"
import { describe, it, mock } from "node:test"
import type * as Fields from "../src/fields.ts"
import { decodeBase64, encodeBase64 } from "../src/fields.ts"

const textDecoder = new TextDecoder()

function referenceDecodeBase64(data: string): string {
  const binary = atob(data)
  return textDecoder.decode(Buffer.from(binary, "latin1"))
}

/** Loads a second copy of the module as a browser would, without `Buffer`. */
async function importWithoutBuffer(): Promise<typeof Fields> {
  const specifier: string = "../src/fields.ts?browser"
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer")!
  Reflect.deleteProperty(globalThis, "Buffer")
  try {
    return await import(specifier)
  } finally {
    Object.defineProperty(globalThis, "Buffer", descriptor)
  }
}

/** Runs with a `toBase64` on the bytes `TextEncoder` returns, or with none when it is undefined. */
function withToBase64(toBase64: ((this: Uint8Array) => string) | undefined, run: () => void): void {
  const encode = mock.method(TextEncoder.prototype, "encode", (text: string) => {
    return Object.assign(new Uint8Array(Buffer.from(text, "utf8")), { toBase64 })
  })
  try {
    run()
  } finally {
    encode.mock.restore()
  }
}

describe("encodeBase64", () => {
  const samples: Array<[text: string, base64: string]> = [
    ["", ""],
    ["a", "YQ=="],
    ["ab", "YWI="],
    ["abc", "YWJj"],
    ["~~~???", "fn5+Pz8/"],
    ["é🚀", "w6nwn5qA"],
    ["\uFEFFa", "77u/YQ=="],
    // Each lone surrogate becomes U+FFFD
    ["\ud800", "77+9"],
    ["\udc00a", "77+9YQ=="],
    ["\udc00\ud800", "77+977+9"],
  ]
  // Around the 32 KiB step of the btoa fallback
  for (const length of [0x7fff, 0x8000, 0x8001, 0x10001]) {
    for (const text of ["x".repeat(length), "é🚀".repeat(length / 6)]) samples.push([text, Buffer.from(text, "utf8").toString("base64")])
  }

  it("encodes with Buffer in Node, even when toBase64 exists", () => {
    withToBase64(() => assert.fail("toBase64 was called"), () => {
      for (const [text, base64] of samples) assert.equal(encodeBase64(text), base64)
    })
  })

  it("uses native toBase64 without Buffer", async () => {
    const browser = await importWithoutBuffer()
    let calls = 0
    withToBase64(function () {
      calls++
      return Buffer.from(this).toString("base64")
    }, () => {
      for (const [text, base64] of samples) assert.equal(browser.encodeBase64(text), base64)
    })
    assert.equal(calls, samples.length)
  })

  it("falls back to btoa without Buffer or toBase64", async () => {
    const browser = await importWithoutBuffer()
    withToBase64(undefined, () => {
      for (const [text, base64] of samples) assert.equal(browser.encodeBase64(text), base64)
    })
  })
})

describe("decodeBase64", () => {
  it("matches reference decoding for empty, ASCII, multibyte emoji, BOM, whitespace, and non-zero padding bits", () => {
    const validInputs = [
      "",
      encodeBase64("hello world"),
      encodeBase64("a"),
      encodeBase64("ab"),
      encodeBase64("abc"),
      encodeBase64("héllo 日本語 🚀 👨‍👩‍👧‍👦 café"),
      // UTF-8 BOM + interior U+FEFF
      Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("lead\uFEFFmid", "utf8")]).toString("base64"),
      // Double BOM (only the leading BOM is stripped)
      Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]).toString("base64"),
      // Lone BOM -> empty string
      Buffer.from([0xef, 0xbb, 0xbf]).toString("base64"),
      // ASCII whitespace-padded base64
      "  SGVs\nbG8=\r\t ",
      "YQ==    ",
      "YQ==\n",
      "YWJ ",
      "\t\n\f\r YWJj \n",
      // Non-zero padding bits accepted by forgiving base64
      "YR==",
      // Invalid UTF-8 sequences (replacement character parity)
      Buffer.from([0xff, 0xfe, 0x80, 0xc0, 0xaf, 0xe0, 0x80, 0xaf, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80, 0xc2]).toString("base64"),
    ]

    for (const input of validInputs) {
      assert.equal(decodeBase64(input), referenceDecodeBase64(input), `mismatch for ${JSON.stringify(input)}`)
    }

    assert.equal(decodeBase64(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("a\uFEFFb", "utf8")]).toString("base64")), "a\uFEFFb")
    assert.equal(decodeBase64(Buffer.from([0xef, 0xbb, 0xbf]).toString("base64")), "")

    const codePoints = Array.from("xé🚀".repeat(16))
    for (let len = 0; len <= 32; len++) {
      const sample = codePoints.slice(0, len).join("")
      assert.equal(decodeBase64(encodeBase64(sample)), sample)
    }
  })

  it("rejects base64url, premature padding, bad lengths, invalid ASCII, and non-ASCII code units like atob", () => {
    const malformedInputs = [
      // base64url characters - and _
      "ab-c",
      "ab_c",
      "SGVsbG8-_w==",
      // premature or misplaced '='
      "A=BC",
      "A===",
      "====",
      "YQ=!",
      "YQ=a",
      "Y=Q=",
      "YQ==YQ==",
      "YQ=\n",
      // invalid lengths
      "A",
      "AAAAA",
      // invalid ASCII characters
      "not!base64!!",
      "!!!!",
      "YWJ!",
      "YWJ\x00",
      // non-ASCII UTF-16 code units whose low 8 bits collide with base64 / '='
      "\u0141\u0141\u0141\u0141",
      "AAA\u0141",
      "AA\u013d=",
      "\u0080AAA",
    ]

    for (const input of malformedInputs) {
      let expectedName: string | undefined
      try {
        referenceDecodeBase64(input)
      } catch (error) {
        expectedName = error instanceof Error ? error.name : String(error)
      }
      assert.ok(expectedName, `expected referenceDecodeBase64 to throw for ${JSON.stringify(input)}`)
      assert.throws(
        () => decodeBase64(input),
        (error: unknown) => error instanceof Error && error.name === expectedName,
        `expected decodeBase64 to throw ${expectedName} for ${JSON.stringify(input)}`,
      )
    }
  })
})
