import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { signInTarget } from "../shared/workspace-routes.ts"
import { isPublicLanding } from "../app/utils/entry-route.ts"

const url = (path: string) => new URL(path, "https://everyplace.example")

test("only public root URLs show the landing to signed-out visitors", () => {
  for (const path of ["/", "/?utm_source=guide"]) assert.ok(isPublicLanding(url(path)), path)
  for (const path of ["/dashboard", "/docs", "/oauth", "/?pair=1", "/?account=1", "/?auth_error=1", "/?changelog=1", "/?workspace=work", "/?item=checkout"])
    assert.ok(!isPublicLanding(url(path)), path)
})

test("guide and workspace links enter sign-in and survive social sign-in or a retry", () => {
  for (const target of ["/?view=add-skill", "/?view=computers", "/?view=connections", "/?view=skills&workspace=team%2Fwork&item=checkout%26review"]) {
    assert.ok(!isPublicLanding(url(target)), target)
    const errorCallbackURL = signInTarget(url(target), true)
    assert.equal(signInTarget(url(target)), target)
    assert.equal(url(errorCallbackURL).searchParams.get("auth_error"), "1")
    assert.equal(signInTarget(url(errorCallbackURL)), target)
  }
})

test("dashboard sign-in returns to the workspace root", () => {
  assert.equal(signInTarget(url("/dashboard")), "/")
  assert.equal(signInTarget(url("/dashboard"), true), "/?auth_error=1")
})

test("the web chats guide links to the dashboard instead of the public homepage", () => {
  const guide = readFileSync(new URL("../docs/guide.md", import.meta.url), "utf8")
  const target = guide.match(/## Web chats\s+1\..*?\[[^\]]+\]\(([^)]+)\)/)?.[1]
  assert.equal(target, "/dashboard")
})
