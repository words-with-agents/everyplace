import type { NitroApp } from "nitro/types"

type CommentsPlugin = (nitroApp: NitroApp) => void
type Fetch = (request: Request, ...rest: unknown[]) => Response | Promise<Response>
type UserData = { owner: string; tables: string[]; delete: (userId: string) => Promise<void> }

// The registries that @vite-hub/comments and @vite-hub/auth share across their chunks.
const RUNTIME = Symbol.for("vitehub.comments.runtime")
const USER_DATA = Symbol.for("vitehub.user-data")
const COMMENT_TABLES = ["vitehub_comment_threads", "vitehub_comment_messages"]
const scope = globalThis as unknown as {
  [RUNTIME]?: unknown
  [USER_DATA]?: WeakMap<object, Map<string, UserData>>
}

/** Browser navigations. The real plugin reads their conditional headers before the page renders, so it has to load first. */
const acceptsHtml = (request: Request) => /\btext\/html\b/i.test(request.headers.get("accept") ?? "")
const isHtmlPage = (response: unknown): response is Response => response instanceof Response
  && response.status === 200
  && (response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html")

/**
 * The Nitro plugin of @vite-hub/comments, loaded on first use. It loads for:
 * - a request below `/_vitehub`: the Console, the comments API, the page tools session and Site access,
 * - an HTML page outside `/api`, because every page gets the page tools script,
 * - a call to the comments API from a server route, such as `/api/feedback`,
 * - an account deletion, which also deletes the person's comments.
 */
export function deferCommentsPlugin(load: () => Promise<{ default: CommentsPlugin }>) {
  return (nitroApp: NitroApp) => {
    const owner = nitroApp.h3 as unknown as { fetch: Fetch }
    const inner = owner.fetch
    const rendered = new WeakMap<Request, Response>()
    let installed: Fetch | undefined
    let installing: Promise<Fetch> | undefined

    const install = () => installing ??= load().then(({ default: plugin }) => {
      // The real plugin wraps the current fetch. Give it the one from startup, so it keeps its place below later wrappers.
      const outer = owner.fetch
      owner.fetch = (request, ...rest) => {
        const response = rendered.get(request)
        rendered.delete(request)
        return response ?? Reflect.apply(inner, owner, [request, ...rest])
      }
      try {
        plugin(nitroApp)
        return installed = owner.fetch
      } finally {
        owner.fetch = outer
      }
    }).catch((error) => {
      installing = undefined
      throw error
    })

    owner.fetch = async (request, ...rest) => {
      const forward = (fetch: Fetch) => Reflect.apply(fetch, owner, [request, ...rest])
      if (installed) return forward(installed)
      const { pathname } = new URL(request.url)
      if (pathname.startsWith("/_vitehub")) return forward(await install())
      if (pathname === "/api" || pathname.startsWith("/api/")) return forward(inner)
      if (acceptsHtml(request)) return forward(await install())
      const response = await forward(inner)
      if (!isHtmlPage(response)) return response
      const fetch = await install()
      rendered.set(request, response)
      return forward(fetch)
    }

    // Installing replaces both entries with the real ones.
    scope[RUNTIME] = async () => {
      await install()
      const runtime = scope[RUNTIME]
      return runtime instanceof Function ? runtime() : runtime
    }
    const owners = scope[USER_DATA] ??= new WeakMap()
    const data = owners.get(nitroApp) ?? new Map<string, UserData>()
    owners.set(nitroApp, data)
    data.set("comments", {
      owner: "comments",
      tables: COMMENT_TABLES,
      async delete(userId) {
        await install()
        await data.get("comments")!.delete(userId)
      },
    })
  }
}

export default deferCommentsPlugin(() => import("../.vitehub/nitro/comments/plugin.mjs"))
