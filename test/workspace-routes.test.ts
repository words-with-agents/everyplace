import assert from "node:assert/strict"
import { test } from "node:test"
import { mockEvent } from "h3"
import links from "../server/middleware/workspace-links.ts"
import { signInTarget, viewPath, workspaceView, workspaceViews } from "../shared/workspace-routes.ts"

const url = (path: string) => new URL(path, "https://example.test")

test("each section has its own reloadable path and a compatible legacy link", async () => {
  for (const view of workspaceViews) {
    const path = viewPath(view)
    assert.equal(workspaceView(path, true), view)
    const result = await links(mockEvent(url("/?view=" + view)))
    assert.equal(result?.headers.get("location"), path)
    assert.equal(await links(mockEvent(url(path))), undefined)
    if (path !== "/") assert.equal((await links(mockEvent(url(path + "/"))))?.headers.get("location"), path)
  }
  assert.equal(viewPath("home"), "/")
  assert.equal(viewPath("add-skill"), "/skills/new")
  assert.equal(workspaceView("/teleproxy", false), "home")
  assert.equal(workspaceView("/unknown", true), "home")
})

test("legacy links keep workspace, item and dialog state without redirecting other routes", async () => {
  const result = await links(mockEvent(url("/?view=connections&workspace=ws_one&item=it_one&changelog=1")))
  assert.equal(result?.headers.get("location"), "/connections?workspace=ws_one&item=it_one&changelog=1")
  assert.equal((await links(mockEvent(url("/?view=//example.org"))))?.headers.get("location"), "/")
  for (const path of ["/oauth", "/docs", "/api/workspaces", "/skills"]) {
    assert.equal(await links(mockEvent(url(path + "?view=connections"))), undefined)
  }
})

test("sign-in returns to the selected section and keeps the OAuth continuation intact", () => {
  assert.equal(signInTarget(url("/connections?workspace=ws_one&item=it_one&auth_error=1")), "/connections?workspace=ws_one&item=it_one")
  assert.equal(signInTarget(url("/skills/new")), "/skills/new")
  assert.equal(signInTarget(url("/oauth?state=a%20b")), "/oauth?state=a%20b")
})

test("provider failures retain the destination and retries remove error parameters", () => {
  const continuation = "/connections?workspace=ws_one&item=it_one&changelog=1"
  const errorTarget = signInTarget(url(continuation), true)
  assert.equal(errorTarget, continuation + "&auth_error=1")
  assert.equal(signInTarget(url(errorTarget + "&error=access_denied&error_description=Cancelled")), continuation)
  const oauth = "/oauth?state=a%20b&sig=abc"
  assert.equal(signInTarget(url(oauth), true), oauth + "&auth_error=1")
  assert.equal(signInTarget(url(oauth + "&auth_error=1&error=access_denied")), oauth)
})
