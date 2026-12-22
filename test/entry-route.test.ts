import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { signInTarget } from "../shared/workspace-routes.ts"
import { entryRoute, staticPublicRoute } from "../app/utils/entry-route.ts"

const url = (path: string) => new URL(path, "https://everyplace.example")

test("the public root redirects signed-in visitors and shows the landing to guests", () => {
  for (const path of ["/", "/?utm_source=guide"]) {
    assert.equal(entryRoute(url(path), true), "redirect", path)
    assert.equal(entryRoute(url(path), false), "landing", path)
  }
})

test("the landing stays accessible with or without a session", () => {
  for (const path of ["/landing", "/landing/", "/landing?workspace=work"]) {
    assert.equal(entryRoute(url(path), true), "landing", path)
    assert.equal(entryRoute(url(path), false), "landing", path)
  }
})

test("privacy and terms stay public even with a session or app query", () => {
  for (const page of ["privacy", "terms"]) {
    for (const suffix of ["", "/", "?account=1"]) {
      for (const signedIn of [true, false]) assert.equal(entryRoute(url("/" + page + suffix), signedIn), page)
    }
    assert.equal(entryRoute(url("/" + page + "/other"), true), "app")
  }
})

test("the dashboard, OAuth and workspace links bypass the public root", () => {
  for (const path of ["/dashboard", "/oauth?state=123", "/skills/new", "/connections?workspace=work", "/?pair=1", "/?account=1", "/?auth_error=1", "/?changelog=1", "/?workspace=work", "/?item=checkout", "/?view=skills"]) {
    assert.equal(entryRoute(url(path), true), "app", path)
    assert.equal(entryRoute(url(path), false), "app", path)
  }
})

test("guide and workspace links enter sign-in and survive social sign-in or a retry", () => {
  for (const target of ["/?view=add-skill", "/?view=computers", "/?view=connections", "/?view=skills&workspace=team%2Fwork&item=checkout%26review"]) {
    assert.equal(entryRoute(url(target), false), "app", target)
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

test("the web chats guide links to a workspace view instead of the public homepage", () => {
  const guide = readFileSync(new URL("../docs/guide.md", import.meta.url), "utf8")
  const target = guide.match(/## Web chats\s+1\..*?\[[^\]]+\]\(([^)]+)\)/)?.[1]
  assert.equal(target, "/plugins")
  assert.equal(staticPublicRoute(url(target)), undefined)
})

test("static public routes skip session checks while root and app routes still check", () => {
  for (const page of ["docs", "privacy", "terms", "landing", "catalog"]) {
    for (const suffix of ["", "/", "/?account=1"]) {
      const request = url("/" + page + suffix)
      assert.equal(staticPublicRoute(request), page)
      assert.equal(entryRoute(request, true), page)
    }
  }
  for (const path of ["/", "/?utm_source=guide", "/dashboard", "/oauth", "/skills", "/privacy/other"]) {
    assert.equal(staticPublicRoute(url(path)), undefined, path)
  }
})

test("public asset misses never enter signed-in workspace rendering", () => {
  for (const path of ["/guide", "/guide/missing.webp", "/table/missing.webp", "/guides/migrate-from-executor/missing", "/everyplace-cli/missing.tgz", "/executor-logos-99.webp", "/executor-catalog.json/", "/plugin-catalog.json/"]) {
    assert.equal(staticPublicRoute(url(path)), "missing-asset", path)
    assert.equal(entryRoute(url(path), true), "missing-asset", path)
  }
})
