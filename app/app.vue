<script setup lang="ts">
import { entryRoute } from "./utils/entry-route"
import type Workspace from "./components/Workspace.vue"

useHead({ htmlAttrs: { lang: "en" }, title: "Everyplace" })

const url = useRequestURL()
const path = url.pathname
const router = useRouter()
const $auth = useAuthClient()
const { data: session, refresh } = await useEveryplaceSession()
const user = computed(() => session.value?.user ?? null)
const providers = computed(() => session.value?.providers ?? null)

const entry = entryRoute(url, Boolean(user.value))
if (entry === "redirect") await navigateTo("/dashboard" + url.search, { redirectCode: 302, replace: true })

const accountOpen = ref(false)
const workspace = ref<InstanceType<typeof Workspace>>()

// Connecting GitHub or Google from Account comes back to /?account=1, so the dialog reopens where it was.
onMounted(() => {
  const url = new URL(location.href)
  if (!url.searchParams.has("account") && !url.searchParams.has("auth_error")) return
  if (user.value && url.searchParams.has("account")) accountOpen.value = true
  if (url.searchParams.has("auth_error") && user.value)
    useToast().add({ title: "That account didn't connect. It may belong to another Everyplace user.", color: "error" })
  url.searchParams.delete("account")
  if (user.value) url.searchParams.delete("auth_error")
  void router.replace(url.pathname + url.search + url.hash)
})

async function logout() {
  accountOpen.value = false
  if (workspace.value && !await workspace.value.finishEditing()) return
  await $auth.signOut()
  await refresh()
}
</script>

<template>
  <UiApp v-if="entry !== 'redirect'">
    <LazyLandingHome v-if="entry === 'landing'" />
    <EveryplaceGuide v-else-if="path === '/docs'" />
    <AccountAgentConsent v-else-if="user && path === '/oauth'" :email="user.email" />
    <template v-else-if="user">
      <Workspace ref="workspace" :user="user" :providers="providers" @account="accountOpen = true" @logout="logout" />
      <AccountSettings v-model:open="accountOpen" :user="user" :providers="providers" @logout="logout" />
    </template>
    <AccountSignIn v-else :providers="providers" @signed-in="refresh" />
  </UiApp>
</template>
