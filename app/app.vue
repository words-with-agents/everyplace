<script setup lang="ts">
import { entryRoute, staticPublicRoute } from "./utils/entry-route"
import { LINK_EMBED_PATH } from "../shared/link-embed"
import { DEVICE_PATH } from "../shared/device-pairing"
import { DROP_CONNECT_PATH } from "./utils/drop-connect"
import type Workspace from "./components/Workspace.vue"

useHead({ htmlAttrs: { lang: "en" }, title: "Everyplace" })

const url = useRequestURL()
const path = url.pathname
const router = useRouter()
const staticPublic = staticPublicRoute(url)
// The framed Link view is a shell with no Everyplace data: it reads only from a machine this browser paired.
const linkEmbed = path === LINK_EMBED_PATH
// So is the page that connects a computer to Drop. Its address carries a one-time code on the way back.
const dropConnect = path === DROP_CONNECT_PATH
const DropConnectView = defineAsyncComponent(() => import("./components/everyplace/DropConnectView.vue"))
const LinkEmbed = defineAsyncComponent(() => import("./components/everyplace/link/LinkEmbed.vue"))
if (staticPublic === "missing-asset") throw createError({ statusCode: 404, statusMessage: "Not Found" })
if (import.meta.server && !staticPublic && !linkEmbed) useResponseHeader("cache-control").value = "private, no-store"
const { data: session, error, refresh } = staticPublic || linkEmbed || dropConnect
  ? { data: ref(null), error: ref(), refresh: async () => {} }
  : await useEveryplaceSession()
const user = computed(() => session.value?.user ?? null)
const providers = computed(() => session.value?.providers ?? null)

const entry = entryRoute(url, Boolean(user.value))
if (entry === "redirect") await navigateTo("/dashboard" + url.search, { redirectCode: 302, replace: true })

const accountOpen = ref<"Account" | "Profile">()
const accountMounted = ref(false)
const workspace = ref<InstanceType<typeof Workspace>>()

function openAccount(section: "Account" | "Profile" = "Account") {
  accountMounted.value = true
  accountOpen.value = section
}

watch(user, (signedIn) => {
  if (!signedIn) accountMounted.value = false
})

// Connecting GitHub or Google from Account comes back to /?account=1, so the dialog reopens where it was.
onMounted(() => {
  if (error.value) return
  const url = new URL(location.href)
  if (!url.searchParams.has("account") && !url.searchParams.has("auth_error")) return
  if (user.value && url.searchParams.has("account")) openAccount("Account")
  if (url.searchParams.has("auth_error") && user.value)
    useToast().add({ title: "That account didn't connect. It may belong to another Everyplace user.", color: "error" })
  url.searchParams.delete("account")
  if (user.value) url.searchParams.delete("auth_error")
  void router.replace(url.pathname + url.search + url.hash)
})

function retrySession() {
  // A fresh home request reruns the signed-in redirect with the original query.
  if (entry === "landing" || url.searchParams.has("account") || url.searchParams.has("auth_error")) return location.reload()
  return refresh()
}

async function logout() {
  accountOpen.value = undefined
  if (workspace.value && !await workspace.value.finishEditing()) return
  const { useAuthClient: getAuthClient } = await import("vite-hub/auth/vue")
  await getAuthClient().signOut()
  await refresh()
}

// Passkey sign-in opens the profile without a page load.
const preloadWorkspace = () => import("./components/Workspace.vue").catch(() => {})
</script>

<template>
  <UiApp v-if="entry !== 'redirect'">
    <ClientOnly v-if="linkEmbed"><LinkEmbed /></ClientOnly>
    <ClientOnly v-else-if="dropConnect"><DropConnectView /></ClientOnly>
    <ClientOnly v-else-if="entry === 'shared-skill'"><LazyEveryplaceSharedSkill :key="router.currentRoute.value.hash" /></ClientOnly>
    <LazyLandingHome v-else-if="entry === 'landing' && !error" />
    <LazyEveryplacePluginCatalog v-else-if="entry === 'catalog'" />
    <LazyEveryplaceGuide v-else-if="entry === 'docs' || entry === 'privacy' || entry === 'terms'" :page="entry" />
    <LazyAccountAgentConsent v-else-if="user && path === '/oauth'" :email="user.email" :services="session?.services" />
    <LazyAccountDeviceApproval v-else-if="user && path === DEVICE_PATH" :email="user.email" />
    <LazyServicesPage v-else-if="user && session?.services && path === '/services'" :email="user.email" />
    <template v-else-if="user">
      <LazyWorkspace ref="workspace" :user="user" :providers="providers" @account="openAccount($event ?? 'Account')" @logout="logout" />
      <LazyAccountSettings v-if="accountMounted" :open="!!accountOpen" :initial-section="accountOpen" @update:open="accountOpen = undefined" :user="user" :providers="providers" @logout="logout" />
    </template>
    <main v-else-if="error">
      <LazyEveryplaceLoadError title="Couldn’t check whether you’re signed in" @retry="retrySession" />
    </main>
    <LazyAccountSignIn v-else :providers="providers" @signed-in="refresh" @passkey-intent="preloadWorkspace" />
  </UiApp>
</template>
