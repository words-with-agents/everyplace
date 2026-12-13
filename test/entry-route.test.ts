import { strict as assert } from "node:assert"
import { test } from "node:test"
import { entryRoute, socialReturnURLs } from "../app/utils/entry-route.ts"

const url = (path: string) => new URL(path, "https://everyplace.example")

test("the public root redirects signed-in visitors and shows the landing to everyone else", () => {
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

test("the dashboard, docs, OAuth and workspace links bypass the public root", () => {
  for (const path of ["/dashboard", "/docs", "/oauth", "/?pair=1", "/?account=1", "/?auth_error=1", "/?changelog=1", "/?workspace=work", "/?item=checkout", "/?view=skills"]) {
    assert.equal(entryRoute(url(path), true), "app", path)
    assert.equal(entryRoute(url(path), false), "app", path)
  }
})

test("guide and workspace links enter sign-in and survive social sign-in or a retry", () => {
  for (const target of ["/?view=add-skill", "/?view=computers", "/?view=connections", "/?view=skills&workspace=team%2Fwork&item=checkout%26review"]) {
    assert.equal(entryRoute(url(target), false), "app", target)
    const { callbackURL, errorCallbackURL } = socialReturnURLs(url(target))
    assert.equal(callbackURL, target)
    assert.equal(url(errorCallbackURL).searchParams.get("auth_error"), "1")
    assert.equal(socialReturnURLs(url(errorCallbackURL)).callbackURL, target)
  }
})

test("social sign-in keeps Dashboard and OAuth entry semantics", () => {
  assert.deepEqual(socialReturnURLs(url("/dashboard")), { callbackURL: "/", errorCallbackURL: "/?auth_error=1" })
  const oauth = "/oauth?client_id=client&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback"
  assert.deepEqual(socialReturnURLs(url(oauth)), { callbackURL: oauth, errorCallbackURL: "/?auth_error=1" })
})
