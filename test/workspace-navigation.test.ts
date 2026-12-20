import assert from "node:assert/strict"
import { test } from "node:test"
import { createMemoryHistory, createRouter, type RouteLocationRaw, type Router } from "vue-router"
import { actionPrompt } from "../app/utils/action-prompt.ts"
import { initialComputerId } from "../app/utils/computer.ts"
import { connectionRows, linkedConnection } from "../app/utils/connection-migration.ts"
import { linkedTargetId, navigateWorkspace, openOrganizationRoute, openWorkspaceItem, replaceWithCreatedSkill, trackSkillFormHistory, workspaceDestination } from "../app/utils/workspace-navigation.ts"
import type { View } from "../shared/workspace-routes.ts"

function harness(start: string) {
  function resolve(location: RouteLocationRaw) {
    const path = typeof location === "string" ? location : "path" in location ? location.path ?? "/" : "/"
    const url = new URL(path, "https://example.test")
    if (typeof location === "object") {
      for (const [key, value] of Object.entries(location.query ?? {})) {
        if (typeof value === "string") url.searchParams.set(key, value)
      }
      url.hash = location.hash ?? ""
    }
    const fullPath = url.pathname + url.search + url.hash
    return { fullPath, href: fullPath, path: url.pathname, hash: url.hash, query: Object.fromEntries(url.searchParams) }
  }
  type Route = ReturnType<typeof resolve>
  type Guard = (to: Route, from: Route) => unknown
  const before: Guard[] = []
  const after: Guard[] = []
  const currentRoute = { value: resolve(start) }
  const stack = [{ path: start, state: {} }]
  let index = 0
  const browser = {
    get location() { return new URL(stack[index]!.path, "https://example.test") },
    history: {
      get state() { return stack[index]!.state },
      replaceState(state: object) { stack[index]!.state = state },
    },
  }

  function change(location: RouteLocationRaw, push: boolean) {
    const to = resolve(location)
    const from = currentRoute.value
    for (const guard of before) guard(to, from)
    currentRoute.value = to
    const entry = { path: to.fullPath, state: {} }
    if (push) stack.splice(++index, stack.length, entry)
    else stack[index] = entry
    for (const guard of after) guard(to, from)
  }
  function traverse(offset: number) {
    index += offset
    change(stack[index]!.path, false)
  }
  const router = {
    currentRoute, resolve,
    push: (location: RouteLocationRaw) => change(location, true),
    replace: (location: RouteLocationRaw) => change(location, false),
    back: () => traverse(-1),
    beforeEach: (guard: Guard) => before.push(guard),
    afterEach: (guard: Guard) => after.push(guard),
  } as unknown as Router
  const history = browser as unknown as Pick<Window, "history" | "location">
  trackSkillFormHistory(router, history)
  return {
    router, current: () => currentRoute.value.fullPath, traverse, reload: () => change(stack[index]!.path, false),
    go: (next: View, workspace: string, target?: string) => navigateWorkspace(router, history, next, workspace, target),
    completeSkill: (workspace: string, itemId: string) => replaceWithCreatedSkill(router, workspace, itemId),
  }
}

const origin = "https://example.test"

test("a copied computer action opens the linked machine, not the primary", () => {
  const workspace = { id: "work", primaryMachineId: "desktop", machines: [{ id: "desktop" }, { id: "laptop" }] }
  const prompt = actionPrompt({ action: "primary", workspace, machineId: "laptop" }, origin)
  const route = new URL(prompt.match(/ at (https:\/\/\S+)\. /)![1]!)
  const query = Object.fromEntries(route.searchParams)
  const select = (current: typeof workspace) => initialComputerId(current, linkedTargetId(current.id, query.workspace, query.machineId))
  assert.equal(select(workspace), "laptop")
  assert.equal(select({ ...workspace, machines: [{ id: "desktop" }] }), null)
  assert.equal(select({ ...workspace, id: "personal" }), null)
  assert.equal(initialComputerId(workspace), "desktop")
  assert.equal(workspaceDestination({ query }, "computers", "personal").query.machineId, undefined)
})

test("a copied app action resolves the exact catalog entry once loaded", () => {
  const prompt = actionPrompt({ action: "connection", workspace: { id: "work" }, appId: "work-mail" }, origin)
  const route = new URL(prompt.match(/ at (https:\/\/\S+)\. /)![1]!)
  const query = Object.fromEntries(route.searchParams)
  const app = { id: "work-mail", name: "Mail", category: "Productivity" }
  const other = { ...app, id: "personal-mail" }
  const id = linkedTargetId("work", query.workspace, query.appId)
  assert.equal(linkedConnection(id, []), undefined)
  assert.equal(linkedConnection(id, [], [other]), undefined)
  assert.equal(linkedConnection(id, [], [other, app])?.app, app)
  assert.equal(linkedConnection(linkedTargetId("personal", query.workspace, query.appId), [], [app]), undefined)
  const row = { app: { slug: app.id, name: app.name, accounts: [], status: "pending" as const }, items: [], setup: { ...app, url: "https://mail.example.test/mcp" } }
  assert.deepEqual(linkedConnection(id, [row], [app]), { row, app: row.setup })
  assert.equal(workspaceDestination({ query }, "connections", "personal").query.appId, undefined)
})

test("Back preserves the original workspace of a stale copied target", async () => {
  for (const [view, key] of [["connections", "appId"], ["computers", "machineId"]] as const) {
    const link = `/${view}?workspace=deleted&${key}=target`
    const app = harness(link)
    await app.go("home", "personal")
    app.traverse(-1)
    assert.equal(app.current(), link)
    const query = app.router.currentRoute.value.query
    assert.equal(linkedTargetId("personal", query.workspace, query[key]), null)
  }
})

test("a copied app action does not offer setup for an already-saved catalog app", () => {
  const app = { id: "work-mail", name: "Mail", category: "Productivity", url: "https://mail.example.test/mcp" }
  const resolve = (saved: { name: string; body: string }[]) => linkedConnection(app.id, connectionRows(saved, [], [app]), [app])
  assert.equal(resolve([])?.app, app)
  assert.deepEqual(resolve([{ name: "Work mail", body: "https://mail.example.test/other" }]), { saved: true })
  assert.deepEqual(resolve([{ name: "Mail", body: "https://executor.example.test/mcp" }]), { saved: true })
  assert.equal(linkedConnection("unknown", [], [app]), undefined)
})

test("switching workspaces keeps both the section and its workspace in history", async () => {
  const app = harness("/?changelog=1")
  assert.equal(app.router.resolve(workspaceDestination(app.router.currentRoute.value, "connections", "personal")).href,
    "/connections?changelog=1&workspace=personal")
  await app.go("connections", "personal")
  await app.go("home", "personal", "work")
  assert.equal(app.current(), "/?changelog=1&workspace=work")
  app.traverse(-1)
  assert.equal(app.current(), "/connections?changelog=1&workspace=personal")
  app.traverse(-1)
  assert.equal(app.current(), "/?changelog=1&workspace=personal")
  await app.go("home", "personal", "work")
  app.traverse(-1)
  assert.equal(app.current(), "/?changelog=1&workspace=personal")
})

test("exiting Add skill from the Skills list returns to its existing entry", async () => {
  const app = harness("/")
  await app.go("skills", "personal")
  await app.go("add-skill", "personal")
  app.reload()
  assert.equal(await app.go("skills", "personal"), "back")
  assert.equal(app.current(), "/skills?workspace=personal")
  app.traverse(-1)
  assert.equal(app.current(), "/?workspace=personal")
  app.traverse(1)
  app.traverse(1)
  assert.equal(await app.go("skills", "personal"), "back")
  app.traverse(-1)
  assert.equal(app.current(), "/?workspace=personal")
})

test("Add skill entered from Home or by a direct link falls back to Skills", async () => {
  const fromHome = harness("/")
  await fromHome.go("add-skill", "personal")
  await fromHome.go("skills", "personal")
  assert.equal(fromHome.current(), "/skills?workspace=personal")
  fromHome.traverse(-1)
  assert.equal(fromHome.current(), "/?workspace=personal")

  const direct = harness("/skills/new?workspace=work")
  await direct.go("skills", "work")
  assert.equal(direct.current(), "/skills?workspace=work")
})

test("saving a new skill keeps the previous skill in history without reopening it", async () => {
  const app = harness("/skills?workspace=personal&item=original")
  await app.go("add-skill", "personal")
  await app.completeSkill("personal", "created")
  assert.equal(app.current(), "/skills?workspace=personal&item=created")
  app.traverse(-1)
  assert.equal(app.current(), "/skills?workspace=personal&item=original")
  app.traverse(1)
  assert.equal(app.current(), "/skills?workspace=personal&item=created")
})

test("cancelling Add skill restores the original item deep link", async () => {
  const app = harness("/skills?workspace=personal&item=original")
  await app.go("add-skill", "personal")
  assert.equal(await app.go("skills", "personal"), "back")
  assert.equal(app.current(), "/skills?workspace=personal&item=original")
})

test("reselecting a linked workspace item requests a replay without adding history", async () => {
  const history = createMemoryHistory()
  const router = createRouter({ history, routes: ["/", "/connections", "/skills", "/scripts", "/instructions"]
    .map(path => ({ path, component: {} })) })
  await router.push("/?workspace=personal")
  for (const view of ["connections", "skills", "scripts", "instructions"] as const) {
    assert.equal(await openWorkspaceItem(router, view, "personal", "saved"), false)
    const link = `/${view}?workspace=personal&item=saved`
    assert.equal(history.location, link)
    assert.equal(await openWorkspaceItem(router, view, "personal", "saved"), true)
    assert.equal(history.location, link)
    history.go(-1, false)
    assert.equal(history.location, "/?workspace=personal")
    await router.replace(history.location)
  }
})

test("replaying a linked item respects navigation guards", async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/skills", component: {} }] })
  await router.push("/skills?workspace=personal&item=saved")
  let guarded = false
  router.beforeEach(() => { guarded = true; return false })
  assert.equal(await openWorkspaceItem(router, "skills", "personal", "saved"), false)
  assert.equal(guarded, true)
})

test("switching to Personal clears organization navigation and Back restores its Work destination", async () => {
  const app = harness("/?workspace=work")
  await openOrganizationRoute(app.router, "quiver", "Skills", "work")
  assert.equal(app.current(), "/dashboard?org=quiver&workspace=work")
  await openOrganizationRoute(app.router, "quiver", "Members", "work")
  const org = "/dashboard?org=quiver&tab=Members&workspace=work"
  assert.equal(app.current(), org)
  await app.go("home", "work", "personal")
  assert.equal(app.current(), "/?workspace=personal")
  app.traverse(-1)
  app.reload()
  assert.equal(app.current(), org)
  await openWorkspaceItem(app.router, "skills", app.router.currentRoute.value.query.workspace as string, "installed")
  assert.equal(app.current(), "/skills?workspace=work&item=installed")
})

test("leaving an organization on the home path preserves its history entry", async () => {
  const org = "/?org=quiver&workspace=work"
  const app = harness(org)
  await app.go("home", "work")
  assert.equal(app.current(), "/?workspace=work")
  app.traverse(-1)
  assert.equal(app.current(), org)
})

test("plugin search and tab are restored on Back and stay out of other pages", async () => {
  const page = "/plugins?workspace=work&tab=skills&search=design"
  const app = harness(page)
  await app.go("models", "work")
  assert.equal(app.current(), "/models?workspace=work")
  app.traverse(-1)
  assert.equal(app.current(), page)
})
