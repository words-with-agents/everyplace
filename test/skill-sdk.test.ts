import assert from "node:assert/strict"
import { test } from "node:test"
import { parseSkillRef, readSkill } from "../cli/src/sdk.mjs"

const pin = "design/review@2"
const release = { organization: "design", name: "review", version: 2, body: "Read this", files: { "refs/list.md": "one" } }

test("reads only the pinned release with its full folder", async t => {
  const controller = new AbortController()
  const request = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://everyplace.dev/api/organizations/design/skills/review/releases/2")
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer reader")
    assert.equal(init.redirect, "manual")
    assert.equal(init.signal?.aborted, false)
    controller.abort()
    assert.equal(init.signal?.aborted, true)
    return Response.json(release)
  })
  for (const invalid of ["design/review@latest", "design/review@0", "../review@1", "design/review@9007199254740992"]) {
    assert.throws(() => parseSkillRef(invalid), /Everyplace pin/)
  }
  await assert.rejects(readSkill(pin, { token: undefined }), /EVERYPLACE_SKILL_TOKEN/)
  assert.equal(request.mock.callCount(), 0)
  assert.deepEqual(await readSkill(pin, { token: "reader", signal: controller.signal }), {
    revision: pin, files: { ...release.files, "SKILL.md": release.body },
  })
})

test("rejects a mismatched release and invalid attachments", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ ...release, version: 3 }))
  const read = () => readSkill(pin, { token: "reader" })
  await assert.rejects(read(), /revision/)
  request.mock.mockImplementation(async () => Response.json({ ...release, files: [] }))
  await assert.rejects(read(), /invalid files/)
  request.mock.mockImplementation(async () => Response.json({ ...release, files: { "../other": "one" } }))
  await assert.rejects(read(), /Invalid skill file/)
  request.mock.mockImplementation(async () => new Response(null, { status: 403 }))
  await assert.rejects(read(), /HTTP 403/)
})
