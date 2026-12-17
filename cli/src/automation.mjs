import { join } from "node:path"
import { routeDelivery } from "@everyplace/ai-automation"
import { hash } from "./files.mjs"
import { t3Environment, t3Home } from "./t3-threads.mjs"

export function route(where, scope, subject, delivery, dispatch) {
  return routeDelivery({
    file: join(where.data, "automation.sqlite"),
    scope: JSON.stringify(scope), subject: JSON.stringify(subject), delivery,
  }, dispatch)
}

export function runnerScope(where, env) {
  const home = where.home ?? env.HOME
  const dir = t3Home(env, home)
  return [home, dir, t3Environment(dir), env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.TELEPROXY_POOL_DIR]
}

export function threadBinding(view) {
  return hash(JSON.stringify([view.projectId, view.providerInstanceId, view.model, view.runtimeMode]))
}

export function availableThread(view, thread, { allowActive = false } = {}) {
  return view?.threadId === thread && view.pendingRequestCount === 0 && (view.activeRunId === null || (allowActive && Boolean(view.activeRunId))) &&
    view.archived === false && view.settled === false && view.snoozed === false && view.parentThreadId === null && !view.readOnly
}
