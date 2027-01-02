import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { createServer, type RequestListener } from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import { test, type TestContext } from "node:test"
import { gzipSync } from "node:zlib"
import { createTar, parseTar } from "nanotar"
import { importFailure, importIndex, importSkills, indexCandidates, saveSkillBatch } from "../app/utils/skill-import.ts"
import { formatSource, ImportError, LIMITS, parseSource, readLimited, skillsInArchive, untar } from "../shared/skill-import.ts"
import { importGithub, importNpm } from "../server/utils/skill-sources.ts"

const skill = (name: string, text = "Body") => `---\nname: ${name}\ndescription: Use for ${name}\n---\n\n${text}\n`
const tar = (files: Record<string, string>) => createTar(Object.entries(files).map(([name, data]) => ({ name, data })))
const sha = (data: Uint8Array) => `sha256:${createHash("sha256").update(data).digest("hex")}`
const live = process.env.EVERYPLACE_LIVE === "1"

test("parses npm, GitHub and index sources and refuses anything else", () => {
  assert.deepEqual(parseSource("npm:@arcjet/skills@1.2.0/skills/cli"), { kind: "npm", name: "@arcjet/skills", version: "1.2.0", path: "skills/cli" })
  assert.deepEqual(parseSource("npm:pkg"), { kind: "npm", name: "pkg", version: undefined, path: "" })
  assert.deepEqual(parseSource("github:anthropics/skills/skills/pdf#main"), { kind: "github", owner: "anthropics", repo: "skills", path: "skills/pdf", ref: "main" })
  assert.equal(parseSource("index:https://example.com/").kind, "index")
  for (const bad of ["npm:../x", "npm:Pkg", "github:owner", "github:a/b/../c", "github:a/b#..", "github:a/b#main#other", "github:a/..git", "github:a/b#x?y", "index:http://example.com", "index:https://u:p@example.com", "https://example.com", "npm:pkg/a/../../b"])
    assert.throws(() => parseSource(bad), ImportError, bad)
  assert.equal(formatSource(parseSource("npm:@a/b@2"), "skills/x"), "npm:@a/b@2/skills/x")
  assert.equal(formatSource(parseSource("github:o/r/skills#v1"), "skills/x"), "github:o/r/skills/x#v1")
})

test("finds every SKILL.md under a path, skips node_modules and counts a copied skill once", async () => {
  const archive = tar({
    "package/skills/pdf-tools/SKILL.md": skill("pdf-tools"),
    "package/skills/Meeting Notes/SKILL.md": "---\ndescription: no name\n---\n",
    "package/.agents/skills/pdf-tools/SKILL.md": skill("pdf-tools", "copy"),
    "package/node_modules/dep/skills/x/SKILL.md": skill("x"),
    "package/docs/README.md": "not a skill",
  })
  const found = await skillsInArchive(gzipSync(archive), { base: "", stripTop: true, source: (dir) => `npm:pkg/${dir}` })
  assert.deepEqual(
    found.map((s) => [s.name, s.source]),
    [
      ["meeting-notes", "npm:pkg/skills/Meeting Notes"],
      ["pdf-tools", "npm:pkg/skills/pdf-tools"],
    ],
  )
  assert.match(found[1]!.body, /Body/)
  const narrowed = await skillsInArchive(archive, { base: "skills/pdf-tools", stripTop: true, source: (dir) => dir })
  assert.deepEqual(narrowed.map((s) => s.name), ["pdf-tools"])
})

test("stops reading a download or a gzip stream at its limit", async () => {
  const bomb = gzipSync(new Uint8Array(LIMITS.unpacked + 1024))
  assert.ok(bomb.byteLength < 100_000)
  await assert.rejects(skillsInArchive(bomb, { base: "", stripTop: true, source: String }), (e: ImportError) => e.status === 413)
  const endless = new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array(64 * 1024)) })
  await assert.rejects(readLimited(endless, 1024 * 1024, "It"), /larger than 1 MB/)
})

function fakeFetch(routes: Record<string, () => Response>, calls: { url: string; init?: RequestInit }[] = []) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const route = routes[url]
    return route ? route() : new Response("missing", { status: 404 })
  }) as typeof fetch
}

test("npm imports read only the registry, and refuse a tarball elsewhere", async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  const archive = gzipSync(tar({ "package/skills/cli/SKILL.md": skill("cli") }))
  const real = globalThis.fetch
  globalThis.fetch = fakeFetch(
    {
      "https://registry.npmjs.org/@acme%2fskills/latest": () => Response.json({ dist: { tarball: "https://registry.npmjs.org/@acme/skills/-/skills-1.0.0.tgz" } }),
      "https://registry.npmjs.org/@acme/skills/-/skills-1.0.0.tgz": () => new Response(archive),
      "https://registry.npmjs.org/evil/latest": () => Response.json({ dist: { tarball: "https://attacker.example/evil.tgz" } }),
    },
    calls,
  )
  try {
    const skills = await importNpm(parseSource("npm:@acme/skills") as never)
    assert.deepEqual(skills.map((s) => [s.name, s.source]), [["cli", "npm:@acme/skills/skills/cli"]])
    assert.ok(calls.every((c) => c.init?.redirect === "manual" && c.url.startsWith("https://registry.npmjs.org/")))
    await assert.rejects(importNpm(parseSource("npm:evil") as never), /won't follow/)
    assert.ok(!calls.some((c) => c.url.includes("attacker")))
    await assert.rejects(importNpm(parseSource("npm:nope") as never), (e: ImportError) => e.status === 404)
  } finally {
    globalThis.fetch = real
  }
})

/** Sends npm downloads to a local server. */
async function downloadServer(t: TestContext, answer: RequestListener) {
  const server = createServer(answer)
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address() as AddressInfo
  const send = globalThis.fetch
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => send(`http://127.0.0.1:${port}${new URL(url).pathname}`, init))
}

const manifest = (name: string) => JSON.stringify({ dist: { tarball: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz` } })
// Random text keeps the archive larger than the part that arrives.
const largeArchive = () => gzipSync(tar({ "package/skills/cli/SKILL.md": skill("cli", randomBytes(90_000).toString("base64")) }))

test("an npm download that stops answering fails as unreachable, before or inside its body", { timeout: 10_000 }, async t => {
  const archive = largeArchive()
  const half = archive.subarray(0, archive.byteLength / 2)
  const timeout = AbortSignal.timeout
  const short = t.mock.method(AbortSignal, "timeout", () => timeout.call(AbortSignal, 200))
  await downloadServer(t, ({ url }, res) => {
    if (url === "/silent/latest") return
    if (url === "/half-manifest/latest") return void res.write('{"dist":')
    if (url?.endsWith("/latest")) return void res.end(manifest(url.split("/")[1]!))
    if (url?.startsWith("/silent-tarball/")) return
    if (url?.startsWith("/first-byte/")) return void res.write(archive.subarray(0, 1))
    if (url?.startsWith("/plain-tar/")) return void res.write(Buffer.from("package/"))
    if (url?.startsWith("/dropped/")) return void res.write(half, () => res.destroy())
    res.write(half)
  })
  for (const name of ["silent", "half-manifest", "silent-tarball", "first-byte", "plain-tar", "half-tarball", "dropped"])
    await assert.rejects(importNpm({ kind: "npm", name, path: "" }), { status: 502, message: `Couldn't reach npm package ${name}. Try again in a minute.` }, name)
  assert.deepEqual([...new Set(short.mock.calls.map(call => call.arguments[0]))], [15_000, 30_000])
})

test("a GitHub download that stops answering fails as unreachable, before or inside its body", { timeout: 10_000 }, async t => {
  const archive = largeArchive()
  const half = archive.subarray(0, archive.byteLength / 2)
  const timeout = AbortSignal.timeout
  const short = t.mock.method(AbortSignal, "timeout", () => timeout.call(AbortSignal, 200))
  await downloadServer(t, ({ url }, res) => {
    if (url?.startsWith("/o/silent/")) return
    if (url?.startsWith("/o/dropped/")) return void res.write(half, () => res.destroy())
    res.write(half)
  })
  for (const repo of ["silent", "half-tarball", "dropped"])
    await assert.rejects(importGithub({ kind: "github", owner: "o", repo, path: "" }), { status: 502, message: `Couldn't reach GitHub repository o/${repo}. Try again in a minute.` }, repo)
  assert.deepEqual([...new Set(short.mock.calls.map(call => call.arguments[0]))], [30_000])
})

// The timeouts stay real here, so only a cancelled body can close the connection in time.
for (const [answered, status, message] of [[404, 404, "doesn't exist or isn't public."], [500, 502, "answered 500."], [302, 502, "answered 302."]] as const) {
  test(`an npm download refused with ${answered} closes its connection without reading the answer`, { timeout: 5_000 }, async t => {
    const closed = Promise.withResolvers<void>()
    await downloadServer(t, (_req, res) => {
      res.on("close", closed.resolve)
      res.writeHead(answered)
      res.write("An answer that never ends")
    })
    await assert.rejects(importNpm({ kind: "npm", name: "gone", path: "" }), { status, message: `npm package gone ${message}` })
    await closed.promise
  })
}

test("an npm download that arrives in pieces imports, and one over the limit is refused", async t => {
  const archive = largeArchive()
  const big = gzipSync(createTar([{ name: "package/big.bin", data: randomBytes(LIMITS.download + 1024) }]), { level: 0 })
  await downloadServer(t, async ({ url }, res) => {
    if (url?.endsWith("/latest")) return void res.end(manifest(url.split("/")[1]!))
    if (url?.startsWith("/big/")) return void res.end(big)
    for (let at = 0; at < archive.byteLength; at += 40_000) {
      res.write(archive.subarray(at, at + 40_000))
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    res.end()
  })
  assert.deepEqual((await importNpm({ kind: "npm", name: "slow", path: "" })).map(s => s.source), ["npm:slow/skills/cli"])
  await assert.rejects(importNpm({ kind: "npm", name: "big", path: "" }), { status: 413, message: /^npm package big is larger than 16 MB/ })
})

test("GitHub imports read one codeload tarball and narrow to the path", async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  const archive = gzipSync(tar({ "repo-abc/skills/a/SKILL.md": skill("a"), "repo-abc/other/b/SKILL.md": skill("b") }))
  const real = globalThis.fetch
  globalThis.fetch = fakeFetch({ "https://codeload.github.com/o/repo/tar.gz/release/v1": () => new Response(archive) }, calls)
  try {
    const skills = await importGithub(parseSource("github:o/repo/skills#release/v1") as never)
    assert.deepEqual(skills.map((s) => [s.name, s.source]), [["a", "github:o/repo/skills/a#release/v1"]])
    assert.deepEqual(calls.map((c) => c.url), ["https://codeload.github.com/o/repo/tar.gz/release/v1"])
    assert.equal(calls[0]?.init?.redirect, "manual")
    assert.equal(new Headers(calls[0]?.init?.headers).has("authorization"), false)
    await assert.rejects(importGithub(parseSource("github:o/missing") as never), { status: 404 })
  } finally {
    globalThis.fetch = real
  }
})

test("reads v0.1 and v0.2 skill indexes without credentials, checking digests", async () => {
  const archive = gzipSync(tar({ "SKILL.md": skill("from-archive") }))
  const md = new TextEncoder().encode(skill("plain"))
  const calls: { url: string; init?: RequestInit }[] = []
  const fetcher = fakeFetch(
    {
      "https://skills.example/.well-known/skills/index.json": () =>
        Response.json({
          skills: [
            { name: "from-archive", type: "archive", url: "/.well-known/skills/a.tar.gz", digest: sha(archive) },
            { name: "plain", type: "skill-md", url: "plain/SKILL.md", digest: sha(md) },
            { name: "listed", description: "v0.1", files: ["SKILL.md", "ref.md"] },
          ],
        }),
      "https://skills.example/.well-known/skills/a.tar.gz": () => new Response(archive),
      "https://skills.example/.well-known/skills/plain/SKILL.md": () => new Response(md),
      "https://skills.example/.well-known/skills/listed/SKILL.md": () => new Response(skill("listed")),
    },
    calls,
  )
  const skills = await importIndex("https://skills.example", fetcher)
  assert.deepEqual(skills.map((s) => s.name), ["from-archive", "plain", "listed"])
  assert.ok(skills.every((s) => s.source === "index:https://skills.example/.well-known/skills/index.json"))
  assert.equal(calls[0]!.url, "https://skills.example/.well-known/agent-skills/index.json")
  assert.ok(calls.every((c) => c.init?.credentials === "omit"))

  const tampered = fakeFetch({
    "https://skills.example/.well-known/agent-skills/index.json": () => Response.json({ skills: [{ name: "x", type: "skill-md", url: "x.md", digest: "sha256:00" }] }),
    "https://skills.example/.well-known/agent-skills/x.md": () => new Response(md),
  })
  await assert.rejects(importIndex("https://skills.example", tampered), /doesn't match the digest/)
})

test("says CORS when the browser can't read an index", async () => {
  const blocked = (async () => {
    throw new TypeError("Failed to fetch")
  }) as typeof fetch
  await assert.rejects(importIndex("https://docs.example", blocked), /docs\.example doesn't let browsers read the skill index \(no CORS header\)/)
  assert.deepEqual(indexCandidates("https://x.dev/docs/"), [
    "https://x.dev/docs/.well-known/agent-skills/index.json",
    "https://x.dev/docs/.well-known/skills/index.json",
  ])
  assert.deepEqual(indexCandidates("https://x.dev/skills.json"), ["https://x.dev/skills.json"])
})

test("live: real npm package, GitHub path and well-known index", { skip: !live && "set EVERYPLACE_LIVE=1" }, async () => {
  const npm = await importNpm(parseSource("npm:@arcjet/skills") as never)
  assert.ok(npm.some((s) => s.name === "cli" && s.source === "npm:@arcjet/skills/skills/cli"), JSON.stringify(npm.map((s) => s.source)))
  const github = await importGithub(parseSource("github:anthropics/skills/skills/pdf") as never)
  assert.deepEqual(github.map((s) => [s.name, s.source]), [["pdf", "github:anthropics/skills/skills/pdf"]])
  const index = await importIndex("https://developers.cloudflare.com")
  assert.ok(index.length > 3 && index.every((s) => s.body.includes("---")), `${index.length} skills`)
})

test("binary assets and a non-UTF-8 SKILL.md leave the other skills usable", async () => {
  const binary = new Uint8Array([0xff, 0x00, 0xfe])
  const archive = createTar([
    { name: "repo/broken/SKILL.md", data: binary },
    { name: "repo/notes/fonts/display.ttf", data: binary },
    { name: "repo/notes/SKILL.md", data: skill("notes") },
  ])
  const found = await skillsInArchive(archive, { base: "", stripTop: true, source: String })
  assert.deepEqual(found.map(item => item.name), ["notes"])
})

test("one malformed skill URL does not prevent loading a valid index entry", async () => {
  const skills = await importIndex("https://skills.example/index.json", fakeFetch({
    "https://skills.example/index.json": () => Response.json({ skills: [
      { name: "bad", type: "skill-md", url: "https://[" },
      { name: "notes", type: "skill-md", url: "/notes.md" },
    ] }),
    "https://skills.example/notes.md": () => new Response(skill("notes")),
  }))
  assert.deepEqual(skills.map(item => item.name), ["notes"])
})

function buildRawTarEntry(opts: {
  name: string
  prefix?: string
  typeflag?: string
  data?: Uint8Array
  base256Size?: boolean
  sizeOverride?: number
}): Uint8Array {
  const te = new TextEncoder()
  const payload = opts.data ?? new Uint8Array(0)
  const size = opts.sizeOverride ?? payload.byteLength
  const pad = (512 - (payload.byteLength % 512)) % 512
  const block = new Uint8Array(512 + payload.byteLength + pad)
  te.encodeInto(opts.name, block.subarray(0, 100))
  te.encodeInto("0000644\0", block.subarray(100, 108))
  te.encodeInto("0001750\0", block.subarray(108, 116))
  te.encodeInto("0001750\0", block.subarray(116, 124))
  if (opts.base256Size) {
    block[124] = 0x80
    let rem = size
    for (let i = 135; i >= 125; i--) {
      block[i] = rem & 0xff
      rem = Math.floor(rem / 256)
    }
  } else {
    te.encodeInto(`${size.toString(8).padStart(11, "0")}\0`, block.subarray(124, 136))
  }
  te.encodeInto("14500000000\0", block.subarray(136, 148))
  block.fill(0x20, 148, 156)
  block[156] = (opts.typeflag ?? "0").charCodeAt(0)
  te.encodeInto("ustar\0", block.subarray(257, 263))
  te.encodeInto("00", block.subarray(263, 265))
  if (opts.prefix) te.encodeInto(opts.prefix, block.subarray(345, 500))
  let sum = 0
  for (let i = 0; i < 512; i++) sum += block[i]!
  te.encodeInto(`${sum.toString(8).padStart(6, "0")}\0 `, block.subarray(148, 156))
  block.set(payload, 512)
  return block
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.byteLength
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

function paxRecord(key: string, value: string): Uint8Array {
  const te = new TextEncoder()
  const body = ` ${key}=${value}\n`
  const bodyLen = te.encode(body).byteLength
  let len = String(bodyLen).length + bodyLen
  while (String(len).length + bodyLen !== len) len = String(len).length + bodyLen
  return te.encode(`${len}${body}`)
}

test("untar handles ustar prefix, GNU L long names, PAX x/g records, and GNU base-256 sizes", async () => {
  const te = new TextEncoder()
  const ustarBody = te.encode(skill("ustar-skill"))
  const gnuLongPath = `repo-sha/skills/${"long-folder/".repeat(4)}gnu-skill/SKILL.md`
  const gnuBody = te.encode(skill("gnu-skill"))
  const paxPath = "repo-sha/skills/café = notes/SKILL.md"
  const paxBody = te.encode(skill("pax-skill"))
  const b256Body = te.encode(skill("b256-skill"))
  const normalBody = te.encode(skill("after-pax"))

  const archive = concatBytes([
    buildRawTarEntry({ name: "my-skill/SKILL.md", prefix: "repo-sha/skills/nested", data: ustarBody }),
    buildRawTarEntry({ name: "././@LongLink", typeflag: "L", data: te.encode(`${gnuLongPath}\0`) }),
    buildRawTarEntry({ name: "truncated-name", data: gnuBody }),
    buildRawTarEntry({ name: "pax_global", typeflag: "g", data: paxRecord("comment", "global") }),
    buildRawTarEntry({ name: "pax_header", typeflag: "x", data: concatBytes([paxRecord("path", paxPath), paxRecord("size", String(paxBody.byteLength))]) }),
    buildRawTarEntry({ name: "ignored-short", data: paxBody, sizeOverride: 0 }),
    buildRawTarEntry({ name: "repo-sha/skills/after/SKILL.md", data: normalBody }),
    buildRawTarEntry({ name: "repo-sha/skills/b256/SKILL.md", data: b256Body, base256Size: true }),
    new Uint8Array(1024),
  ])

  for (const input of [archive, gzipSync(archive)]) {
    const found = await skillsInArchive(input, { base: "", stripTop: true, source: dir => dir })
    assert.deepEqual(
      found.map(item => [item.name, item.source]),
      [
        ["after-pax", "skills/after"],
        ["b256-skill", "skills/b256"],
        ["pax-skill", "skills/café = notes"],
        ["ustar-skill", "skills/nested/my-skill"],
        ["gnu-skill", "skills/long-folder/long-folder/long-folder/long-folder/gnu-skill"],
      ],
    )
  }
})

test("untar skips non-matching entries with nanotar parity and rejects corrupt or oversized archives", async () => {
  const entries: { name: string; data?: string }[] = []
  for (let i = 0; i < 400; i++) {
    entries.push({ name: `repo-abc/src/dir-${i % 10}/file-${i}.ts`, data: `export const x${i} = "${"a".repeat(200)}"\n` })
  }
  entries.push(
    { name: "repo-abc/skills/alpha/SKILL.md", data: skill("alpha") },
    { name: "./repo-abc/skills/beta/SKILL.md", data: skill("beta") },
    { name: "repo-abc/skills/empty/SKILL.md", data: "" },
    { name: "repo-abc/skills/dir-only/" },
    { name: "repo-abc/skills/too-big/SKILL.md", data: skill("big", "z".repeat(LIMITS.skillFile + 128)) },
  )
  const archive = createTar(entries)
  const keep = (name: string) => name.endsWith("/SKILL.md")

  const expected = parseTar(archive, { filter: f => f.type === "file" && keep(f.name) })
  const actual = await untar(gzipSync(archive), keep)
  assert.deepEqual(
    actual.map(f => ({ name: f.name, size: f.size, data: f.data ? Buffer.from(f.data) : undefined })),
    expected.map(f => ({ name: f.name, size: f.size, data: f.data ? Buffer.from(f.data) : undefined })),
  )

  const skills = await skillsInArchive(gzipSync(archive), { base: "", stripTop: true, source: dir => dir })
  assert.deepEqual(skills.map(s => s.name), ["alpha", "beta"])

  // Corrupt gzip
  await assert.rejects(untar(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]), () => true), (e: ImportError) => e.status === 422)
  // Corrupt tar header checksum
  const garbage = new Uint8Array(1024).fill(0x41)
  await assert.rejects(untar(garbage, () => true), (e: ImportError) => e.status === 422)
  // Truncated tar payload
  const valid = buildRawTarEntry({ name: "a/SKILL.md", data: new TextEncoder().encode("hello".repeat(200)) })
  await assert.rejects(untar(valid.subarray(0, 700), () => true), (e: ImportError) => e.status === 422)
  // Oversized uncompressed tar
  await assert.rejects(untar(new Uint8Array(LIMITS.unpacked + 512), () => true), (e: ImportError) => e.status === 413)
})

test("importIndex fetches entries with bounded concurrency 6, preserves duplicate order, and propagates errors", async () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const count = 12
  const delayMs = 40
  let inFlight = 0
  let maxInFlight = 0
  const indexBody = {
    skills: Array.from({ length: count }, (_, i) => ({
      name: `skill-${i}`,
      type: "skill-md",
      url: `/skills/skill-${i}.md`,
    })),
  }
  const bodies = new Map<string, string>(
    Array.from({ length: count }, (_, i) => [`https://skills.example/skills/skill-${i}.md`, skill(`skill-${i}`, `Body ${i}`)]),
  )
  const concurrentFetcher: typeof fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input)
      if (url === "https://skills.example/index.json") return Response.json(indexBody)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        await sleep(delayMs)
        const text = bodies.get(url)
        return text ? new Response(text) : new Response("missing", { status: 404 })
      } finally {
        inFlight--
      }
    },
    { preconnect: globalThis.fetch.preconnect },
  )

  const startedAt = performance.now()
  const loaded = await importIndex("https://skills.example/index.json", concurrentFetcher)
  const elapsedMs = performance.now() - startedAt
  assert.equal(loaded.length, count)
  assert.deepEqual(loaded.map((item) => item.name), Array.from({ length: count }, (_, i) => `skill-${i}`))
  assert.equal(maxInFlight, 6, `expected peak concurrency 6, got ${maxInFlight}`)
  assert.ok(elapsedMs < count * delayMs * 0.6, `expected ~2 waves, took ${Math.round(elapsedMs)}ms`)

  // Duplicate skill names keep the first entry in index order even when a later entry finishes faster.
  const dupFetcher: typeof fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input)
      if (url === "https://skills.example/dup.json") {
        return Response.json({
          skills: [
            { name: "first", type: "skill-md", url: "/first.md" },
            { name: "second", type: "skill-md", url: "/second.md" },
            { name: "third", type: "skill-md", url: "/third.md" },
          ],
        })
      }
      if (url.endsWith("/first.md")) {
        await sleep(50)
        return new Response(skill("shared", "winner"))
      }
      if (url.endsWith("/second.md")) {
        await sleep(5)
        return new Response(skill("shared", "loser"))
      }
      await sleep(10)
      return new Response(skill("other", "other"))
    },
    { preconnect: globalThis.fetch.preconnect },
  )
  const deduped = await importIndex("https://skills.example/dup.json", dupFetcher)
  assert.deepEqual(deduped.map((item) => item.name), ["shared", "other"])
  assert.match(deduped[0]!.body, /winner/)

  // Download and digest errors propagate cleanly and stop starting subsequent waves.
  let fetchedEntries = 0
  const failingFetcher: typeof fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input)
      if (url === "https://skills.example/fail.json") return Response.json(indexBody)
      fetchedEntries++
      if (url.endsWith("/skill-1.md")) return new Response("boom", { status: 500 })
      await sleep(30)
      return new Response(skill("ok"))
    },
    { preconnect: globalThis.fetch.preconnect },
  )
  await assert.rejects(importIndex("https://skills.example/fail.json", failingFetcher), /answered 500/)
  assert.ok(fetchedEntries <= 6, `expected error to stop wave 2, fetched ${fetchedEntries}`)
})

test("saveSkillBatch saves with bounded concurrency 6 and preserves failed count and last item in batch order", async () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const batch = Array.from({ length: 12 }, (_, i) => ({ name: `s-${i}` }))
  const failing = new Set(["s-2", "s-7", "s-11"])
  let inFlight = 0
  let maxInFlight = 0
  const attempted: string[] = []

  const startedAt = performance.now()
  const result = await saveSkillBatch(batch, async (item) => {
    attempted.push(item.name)
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      // Make s-10 slower than s-9 so wall-clock completion order differs from batch order.
      const ms = item.name === "s-10" ? 45 : 25
      await sleep(ms)
      if (failing.has(item.name)) throw new Error(`failed ${item.name}`)
      return { id: `id-${item.name}` }
    } finally {
      inFlight--
    }
  })
  const elapsedMs = performance.now() - startedAt

  assert.equal(attempted.length, batch.length)
  assert.equal(result.failed, 3)
  assert.deepEqual(result.last, { id: "id-s-10" })
  assert.equal(maxInFlight, 6, `expected peak concurrency 6, got ${maxInFlight}`)
  assert.ok(elapsedMs < batch.length * 25 * 0.65, `expected ~2 waves, took ${Math.round(elapsedMs)}ms`)

  const allFailed = await saveSkillBatch(batch.slice(0, 3), async () => {
    throw new Error("nope")
  })
  assert.deepEqual(allFailed, { failed: 3, last: undefined })
})

test("an import that cannot reach Everyplace does not blame the source", async t => {
  const { ofetch } = await import(createRequire(import.meta.resolve("nuxt")).resolve("ofetch"))
  let answer = () => Promise.reject<Response>(new TypeError("fetch failed"))
  t.mock.method(globalThis, "fetch", () => answer())
  t.after(() => { delete (globalThis as { $fetch?: unknown }).$fetch })
  Object.assign(globalThis, { $fetch: (path: string, options: object) => ofetch(new URL(path, "https://everyplace.test").href, { ...options, retry: 0 }) })
  const shown = () => importSkills("github:owner/repo").then(() => assert.fail("the import should fail"), importFailure)
  assert.equal(await shown(), "Everyplace can’t be reached. Check your connection and try again.")
  answer = async () => new Response("<h1>Bad gateway</h1>", { status: 502 })
  assert.equal(await shown(), "That didn’t work. Try again.")
  answer = async () => Response.json({ message: "No repository there." }, { status: 404 })
  assert.equal(await shown(), "No repository there.")
})
