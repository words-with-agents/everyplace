import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { gzipSync } from "node:zlib"
import { createTar } from "nanotar"
import { importIndex, indexCandidates } from "../app/utils/skill-import.ts"
import { formatSource, ImportError, LIMITS, parseSource, readLimited, skillsInArchive } from "../shared/skill-import.ts"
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

test("GitHub imports read one codeload tarball and narrow to the path", async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  const archive = gzipSync(tar({ "repo-abc/skills/a/SKILL.md": skill("a"), "repo-abc/other/b/SKILL.md": skill("b") }))
  const real = globalThis.fetch
  globalThis.fetch = fakeFetch({ "https://codeload.github.com/o/repo/tar.gz/release/v1": () => new Response(archive) }, calls)
  try {
    const skills = await importGithub(parseSource("github:o/repo/skills#release/v1") as never)
    assert.deepEqual(skills.map((s) => [s.name, s.source]), [["a", "github:o/repo/skills/a#release/v1"]])
    assert.deepEqual(calls.map((c) => c.url), ["https://codeload.github.com/o/repo/tar.gz/release/v1"])
    assert.equal(calls[0]?.init?.redirect, "error")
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
