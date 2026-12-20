import type { RouteLocationNormalized, Router } from "vue-router"
import { viewPath, type View } from "../../shared/workspace-routes.ts"

const skills = viewPath("skills")
const addSkill = viewPath("add-skill")
const skillOrigin = "everyplaceSkillOrigin"
type BrowserHistory = Pick<Window, "history" | "location">

function rememberSkillsOrigin(browser: BrowserHistory, workspace: string) {
  browser.history.replaceState({ ...browser.history.state, [skillOrigin]: workspace }, "")
}

export function workspaceDestination(route: Pick<RouteLocationNormalized, "query">, next: View, workspaceId: string | null) {
  return { path: viewPath(next), query: { ...route.query, search: undefined, workspace: workspaceId ?? undefined, org: undefined, tab: undefined, view: undefined, item: undefined, machineId: undefined, appId: undefined } }
}

export function linkedTargetId(workspaceId: string | undefined, workspaceQuery: unknown, targetQuery: unknown) {
  if (targetQuery === undefined) return undefined
  return workspaceId && workspaceId === workspaceQuery && typeof targetQuery === "string" && targetQuery ? targetQuery : null
}

export function openOrganizationRoute(router: Router, slug: string, tab: string, workspaceId: string | null) {
  return router.push({ path: "/dashboard", query: { org: slug, tab: tab === "Skills" ? undefined : tab, workspace: workspaceId ?? undefined } })
}

export async function openWorkspaceItem(router: Router, next: View, workspaceId: string | null, itemId: string) {
  const current = router.currentRoute.value
  const destination = workspaceDestination(current, next, workspaceId)
  const target = { ...destination, query: { ...destination.query, item: itemId } }
  if (router.resolve(target).fullPath !== current.fullPath) {
    await router.push(target)
    return false
  }
  return !await router.push({ ...target, force: true, replace: true })
}

export function replaceWithCreatedSkill(router: Router, workspaceId: string, itemId: string) {
  const target = workspaceDestination(router.currentRoute.value, "skills", workspaceId)
  return router.replace({ ...target, query: { ...target.query, item: itemId } })
}

export async function navigateWorkspace(router: Router, browser: BrowserHistory, next: View, workspaceId: string | null, targetWorkspace = workspaceId) {
  const from = router.currentRoute.value
  const target = workspaceDestination(from, next, targetWorkspace)
  if (from.path === addSkill && target.path === skills) {
    if (targetWorkspace && from.query.workspace === targetWorkspace && browser.history.state?.[skillOrigin] === targetWorkspace) {
      router.back()
      return "back"
    }
    await router.replace(target)
    return
  }
  if (!from.query.org && from.path === target.path && workspaceId === targetWorkspace) {
    await router.replace(target)
    return
  }
  const copiedTarget = from.query.appId !== undefined || from.query.machineId !== undefined
  if (!from.query.org && !copiedTarget && workspaceId && from.query.workspace !== workspaceId) {
    const scoped = { path: from.path, query: { ...from.query, workspace: workspaceId }, hash: from.hash }
    await router.replace(scoped)
    if (router.currentRoute.value.fullPath !== router.resolve(scoped).fullPath) return
  }
  const openedFromSkills = from.path === skills && target.path === addSkill && workspaceId === targetWorkspace
  await router.push(target)
  if (openedFromSkills && targetWorkspace && router.currentRoute.value.fullPath === router.resolve(target).fullPath)
    rememberSkillsOrigin(browser, targetWorkspace)
}

/** Preserve the form's origin when Nuxt replaces browser history state on popstate or startup. */
export function trackSkillFormHistory(router: Router, browser: BrowserHistory) {
  const origins = new WeakMap<RouteLocationNormalized, string>()
  router.beforeEach((to, from) => {
    const workspace = to.query.workspace
    if (to.path !== addSkill || typeof workspace !== "string" || browser.history.state?.[skillOrigin] !== workspace) return
    const currentEntry = new URL(router.resolve(to.fullPath).href, browser.location.href).href === browser.location.href
    const sameForm = from.path === addSkill && from.query.workspace === workspace
    if (currentEntry || sameForm) origins.set(to, workspace)
  })
  router.afterEach((to, _from, failure) => {
    const origin = origins.get(to)
    if (!failure && origin) rememberSkillsOrigin(browser, origin)
  })
}
