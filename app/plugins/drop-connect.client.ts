// Drop's consent page returns to /link/drop with a one-time code in the address. Take it into memory and drop
// it from the address bar and the history entry before the router reads the address (`nuxt:router` runs at -20).
import { DROP_CONNECT_PATH, holdReturn, readReturn } from "../utils/drop-connect"

export default defineNuxtPlugin({
  name: "drop-connect",
  order: -25,
  setup() {
    if (location.pathname !== DROP_CONNECT_PATH) return
    if (!/[?&](code|state|error)=/.test(location.search)) return
    holdReturn(readReturn(location.search))
    history.replaceState(history.state, "", location.pathname)
  },
})
