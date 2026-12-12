export default defineNuxtPlugin((app) => {
  const updateReady = useState("loadout-update-ready", () => false)
  app.hooks.hookOnce("app:manifest:update", () => {
    updateReady.value = true
  })
})
