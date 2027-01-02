import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { decodeBase64 } from "../src/fields.ts"

const textDecoder = new TextDecoder()
const encodeBase64 = (text: string) => Buffer.from(text, "utf8").toString("base64")

function referenceDecodeBase64(data: string): string {
  const binary = atob(data)
  return textDecoder.decode(Buffer.from(binary, "latin1"))
}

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
