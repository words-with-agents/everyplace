import assert from "node:assert/strict"
import { test } from "node:test"
import { createTar } from "nanotar"
import { indexCandidates } from "../app/utils/skill-import.ts"
import { containsSecret } from "../shared/redaction.ts"
import { nameKey } from "../shared/skill-files.ts"
import { untar } from "../shared/skill-import.ts"
import { trimEndChars } from "../shared/trim-end.ts"

// The single expression that defines what counts as a JWT. The two-step match must agree with it on every text.
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/
const REST = ".bbbbbbbbbb.cccccccccc"

/** Loose limit: each input takes milliseconds in linear time and well over the limit in quadratic time. */
function withinLimit<T>(label: string, run: () => T): T {
  const started = performance.now()
  const result = run()
  const took = performance.now() - started
  assert.ok(took < 1000, `${label} took ${Math.round(took)} ms`)
  return result
}

/** A seeded generator, so a failure repeats. */
function picker(seed: number) {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}

/** A GNU long-name entry followed by the file it names. */
function longNameTar(longName: string) {
  const archive = createTar([{ name: "././@LongLink", data: longName }, { name: "short", data: "body" }])
  archive[156] = "L".charCodeAt(0)
  archive.fill(0x20, 148, 156)
  const sum = archive.subarray(0, 512).reduce((total, byte) => total + byte, 0)
  new TextEncoder().encodeInto(`${sum.toString(8).padStart(6, "0")}\0 `, archive.subarray(148, 156))
  return archive
}

test("containsSecret finds a JWT wherever its header starts", () => {
  const cases: [string, boolean][] = [
    [`eyJabcdefghij${REST}`, true],
    [`Authorization: eyJabcdefghij${REST}, then more`, true],
    [`a-eyJabcdefghijk${REST}`, true],
    [`eyJabcdefghijk-eyJabcdefghijk${REST}`, true],
    [`eyJabc-eyJabcdefghijk${REST}`, true],
    [`eyJabcdefghijk.short.eyJabcdefghijk${REST}`, true],
    [`eyJabcdefghijk.eyJabcdefghijk${REST}`, true],
    [`eyJabcdefghijk eyJabcdefghijk${REST}`, true],
    [`xeyJabcdefghijk${REST}`, false],
    [`_eyJabcdefghijk${REST}`, false],
    [`eyJabcdefghi${REST}`, false],
    ["eyJabcdefghij.bbbbbbbbb.cccccccccc", false],
    ["eyJabcdefghij.bbbbbbbbbb.ccccccccc", false],
    ["eyJabcdefghij.bbbbbbbbbb", false],
    ["eyJabcdefghij..bbbbbbbbbb.cccccccccc", false],
  ]
  for (const [text, expected] of cases) {
    assert.equal(JWT.test(text), expected, text)
    // Twice, since a match must not depend on where the last one ended.
    assert.equal(containsSecret(text), expected, text)
    assert.equal(containsSecret(text), expected, text)
    const json = JSON.stringify({ body: `first line\n${text}\n"end"` })
    assert.equal(containsSecret(json), expected, json)
    assert.equal(containsSecret(JSON.stringify(json)), expected, json)
  }
})

test("containsSecret agrees with the single JWT expression on random texts", () => {
  const pick = picker(24)
  const pieces = ["eyJ", "eyJ", "abcdefghij", "abcdefghij", "abcdefghi", "a", "Z9", "-", "_"]
  const breaks = [".", ".", ".", ".", ".", "..", " ", "\n", "é", "/"]
  let found = 0
  for (let i = 0; i < 20_000; i++) {
    let text = ""
    for (let segments = 1 + pick(7); segments > 0; segments--) {
      for (let n = 1 + pick(4); n > 0; n--) text += pieces[pick(pieces.length)]
      text += breaks[pick(breaks.length)]
    }
    const expected = JWT.test(text)
    if (expected) found++
    assert.equal(containsSecret(text), expected, JSON.stringify(text))
  }
  assert.ok(found > 200, `only ${found} texts held a JWT`)
})

test("containsSecret reads a long run of JWT headers in linear time", () => {
  const run = "eyJabcdefghijk-".repeat(20_000)
  assert.equal(withinLimit("a run without a JWT", () => containsSecret(run)), false)
  assert.equal(withinLimit("a run that ends in a JWT", () => containsSecret(run + REST)), true)
})

test("untar drops the NULs that end a GNU long name, and only those", async () => {
  const long = `${"folder/".repeat(20)}SKILL.md`
  for (const [longName, expected] of [[long, long], [`${long}\0`, long], [`${long}\0\0\0`, long], [`${long}\0x\0`, `${long}\0x`]] as const) {
    assert.deepEqual((await untar(longNameTar(longName), () => true)).map(file => file.name), [expected])
  }
  // A name of NULs alone is empty, so the entry is skipped.
  assert.deepEqual(await untar(longNameTar("\0\0\0"), () => true), [])

  const archive = longNameTar(`${"\0".repeat(256 * 1024)}x`)
  const started = performance.now()
  assert.equal((await untar(archive, () => true)).length, 1)
  assert.ok(performance.now() - started < 1000, "a long run of NULs is read in linear time")
})

test("nameKey and indexCandidates trim only what ends the text, in linear time", () => {
  for (const [name, key] of [["Notes", "notes"], ["Notes. .", "notes"], [".a.b", ".a.b"], [". .", ""], ["", ""], ["a.\t", "a.\t"], ["CAFE\u0301.", "café"]] as const) {
    assert.equal(nameKey(name), key)
  }
  const dots = `${". ".repeat(128 * 1024)}x`
  assert.equal(withinLimit("nameKey", () => nameKey(dots)), dots)

  const under = (base: string) => ["agent-skills", "skills"].map(folder => `https://skills.example${base}/.well-known/${folder}/index.json`)
  assert.deepEqual(indexCandidates("https://skills.example"), under(""))
  assert.deepEqual(indexCandidates("https://skills.example/docs///?q=1#top"), under("/docs"))
  assert.deepEqual(indexCandidates("https://skills.example/a//b/"), under("/a//b"))
  const slashes = `/docs${"/".repeat(256 * 1024)}x`
  assert.deepEqual(withinLimit("indexCandidates", () => indexCandidates(`https://skills.example${slashes}`)), under(slashes))
})

test("trimEndChars agrees with the expressions it replaces on random texts", () => {
  const pick = picker(7)
  for (const [chars, expression] of [["\0", /\0+$/], [". ", /[. ]+$/], ["/", /\/+$/]] as const) {
    const pieces = [...chars, ...chars, "a", "\n", "é", "😀"]
    for (let i = 0; i < 10_000; i++) {
      let text = ""
      for (let n = pick(10); n > 0; n--) text += pieces[pick(pieces.length)]
      assert.equal(trimEndChars(text, chars), text.replace(expression, ""), JSON.stringify(text))
    }
  }
})
