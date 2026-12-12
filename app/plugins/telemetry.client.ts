import { views, type BrowserEvent } from "../../shared/telemetry"

export default defineNuxtPlugin((app) => {
  const visit = useCookie("everyplace-visit", { maxAge: 1800, sameSite: "lax", secure: location.protocol === "https:" })
  if (!visit.value) visit.value = crypto.randomUUID()
  const router = useRouter()
  const { data: session } = useNuxtData<{ user: SessionUser | null }>("everyplace-session")
  let errors = 0

  function report(action: BrowserEvent["action"], error?: unknown) {
    const name = router.currentRoute.value.query.view
    const view = session.value?.user ? views.find(v => v === name) ?? "home" : "signin"
    if (action !== "view" && ++errors > 10) return
    const errorType = error instanceof Error ? error.name : ""
    const payload = {
      action, view,
      ...(action === "view" ? {} : { errorType: ["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "NetworkError"].includes(errorType) ? errorType : "Other" }),
    }
    void fetch("/api/telemetry", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), keepalive: true,
    }).catch(() => {})
  }

  app.hook("app:mounted", () => {
    watch([() => !!session.value?.user, () => router.currentRoute.value.query.view], ([signedIn], previous) => {
      if (!signedIn && previous[0]) visit.value = crypto.randomUUID()
      report("view")
    }, { immediate: true, flush: "post" })
  })
  app.hook("vue:error", error => report("vue_error", error))
  window.addEventListener("error", event => report("script_error", event.error))
  window.addEventListener("unhandledrejection", event => report("unhandled_rejection", event.reason))
})
