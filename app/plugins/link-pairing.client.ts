// A pairing link carries a one-time secret after `#fleetlink=`. Take it into memory and drop it from the
// address bar and the history entry before the router reads the address (`nuxt:router` runs at -20).
import { holdPairing } from "../utils/link-pairing"

export default defineNuxtPlugin({
  name: "link-pairing",
  order: -25,
  setup() {
    const take = () => {
      if (!location.hash.includes("fleetlink=")) return
      holdPairing(location.href, performance.now(), true)
      history.replaceState(history.state, "", location.pathname + location.search)
    }
    take()
    // A link opened in a tab that already shows the app only changes the fragment, which fires popstate
    // without a reload. Registered before the router's own listener, so the router never sees it.
    addEventListener("popstate", take)
  },
})
