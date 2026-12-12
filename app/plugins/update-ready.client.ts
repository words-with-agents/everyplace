export default defineNuxtPlugin((app) => {
  const updateReady = useState("everyplace-update-ready", () => false)
  app.hooks.hookOnce("app:manifest:update", () => {
    updateReady.value = true
  })
})
