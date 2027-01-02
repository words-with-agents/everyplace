<script lang="ts">
const ADDED_FORMAT = new Intl.DateTimeFormat("en", { dateStyle: "medium" })
</script>

<script setup lang="ts">
import LoadError from "../everyplace/LoadError.vue"
import { PASSKEY_CHECK_NEEDED } from "../../../shared/recent-passkey"

const open = defineModel<boolean>("open", { default: false })
const { user, providers, initialSection, lostPasskey } = defineProps<{ user: SessionUser; providers?: AuthProviders | null; initialSection?: "Profile" | "Account"; lostPasskey?: "back" | "failed" }>()
const emit = defineEmits<{ logout: [] }>()

const $auth = useAuthClient()
const toast = useToast()
const colorMode = useColorMode()
const sections = [
  { title: "Profile", label: "Account", icon: "i-mingcute-user-3-line" },
  { title: "Account", label: "Sign-in", icon: "i-lucide-key-round" },
  { title: "Appearance", label: "Appearance", icon: "i-mingcute-palette-line" },
]
const section = ref("Account")
const themes = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
]

interface Passkey {
  id: string
  name?: string | null
  createdAt?: string | Date | null
  deviceType?: string
}

// Read when the dialog opens, so a passkey added elsewhere shows up the next time.
const { data, error, pending, refresh } = useAsyncData(
  `everyplace-account-${user.id}`,
  async () => {
    const [accounts, passkeys, consents] = await Promise.all([$auth.listAccounts(), $auth.passkey.listUserPasskeys(), $auth.oauth2.getConsents()])
    const failed = accounts.error ?? passkeys.error ?? consents.error
    if (failed) throw new Error(failed.message)
    return {
      agents: consents.data ?? [],
      providerIds: new Set((accounts.data ?? []).map((account: { providerId: string }) => account.providerId)),
      passkeys: (passkeys.data ?? []) as Passkey[],
    }
  },
  { server: false, immediate: false },
)
watch(open, (isOpen) => {
  if (!isOpen) return
  section.value = initialSection ?? "Account"
  refresh()
}, { immediate: true })

const passkeys = computed(() => data.value?.passkeys ?? [])
const linked = computed(() => [
  { id: "github" as const, label: "GitHub", available: Boolean(providers?.github) },
  { id: "google" as const, label: "Google", available: Boolean(providers?.google) },
].map((provider) => ({ ...provider, connected: Boolean(data.value?.providerIds.has(provider.id)) })))
// The last way in can't be removed, or the account would lock itself out.
const waysIn = computed(() => passkeys.value.length + linked.value.filter((provider) => provider.connected).length)

const busy = ref<string | null>(null)

function fail(message: string) {
  toast.add({ title: message, color: "error", icon: "i-lucide-circle-alert" })
}

/** The auth client throws when nothing answers, and returns every other failure. */
const unanswered = (cause: unknown) => ({ error: { code: undefined, message: problemText(cause) } })

async function disconnect(id: string) {
  const { error } = await $auth.oauth2.deleteConsent({ id }).catch(unanswered)
  if (error) return fail(error.message || "Couldn't disconnect this agent.")
  await refresh()
}

/** Changes the passkeys. Somebody who has one can be asked for it first, and then the change goes again. */
async function changePasskeys<T extends { error?: { code?: string; message?: string } | null } | undefined>(change: () => Promise<T>) {
  const result = await change()
  if (result?.error?.code !== PASSKEY_CHECK_NEEDED) return result
  const check = await $auth.signIn.passkey()
  if (!check?.error) return change()
  return authErrorText(check.error, "") === null ? result : check
}

async function addPasskey() {
  busy.value = "add"
  const result = await changePasskeys(() => $auth.passkey.addPasskey({ name: passkeyDeviceName() })).catch(unanswered)
  busy.value = null
  const failure = authErrorText(result?.error, "Couldn't add the passkey.")
  if (failure) return fail(failure)
  toast.add(result?.error ? { title: "No passkey was added. Try again." } : { title: "Passkey added", icon: "i-lucide-check" })
  await refresh()
}

async function saveRename(id: string, name: string) {
  const { error } = await changePasskeys(() => $auth.passkey.updatePasskey({ id, name })).catch(unanswered)
  if (error) throw new Error(error.message || "Couldn't rename the passkey.")
  await refresh()
}

async function removePasskey(id: string) {
  busy.value = id
  const { error } = await changePasskeys(() => $auth.passkey.deletePasskey({ id })).catch(unanswered)
  busy.value = null
  if (error) return fail(error.message || "Couldn't remove the passkey.")
  await refresh()
}

async function connect(provider: "github" | "google") {
  busy.value = provider
  const { error } = await $auth.linkSocial({ provider, callbackURL: "/?account=1", errorCallbackURL: "/?account=1&auth_error=1" }).catch(unanswered)
  if (error) {
    busy.value = null
    fail(error.message || "Couldn't start connecting.")
  }
}

const added = (date?: string | Date | null) =>
  date ? `Added ${ADDED_FORMAT.format(new Date(date))}` : "Passkey"
</script>

<template>
  <UiModal v-model:open="open" title="Settings" description="Your account, sign-in and appearance." hide-description>
    <template #navigation>
      <nav aria-label="Settings" class="flex flex-wrap gap-1 px-3 pb-3 md:flex-col">
        <button
          v-for="item in sections" :key="item.title" type="button"
          class="everyplace-nav max-md:!w-auto max-md:!px-2" :aria-current="section === item.title ? 'page' : undefined"
          @click="section = item.title"
        >
          <UiIcon :name="item.icon" class="max-md:hidden" /> {{ item.label }}
        </button>
      </nav>
    </template>
    <template #body>
      <h2 class="mb-6 text-lg font-semibold text-highlighted">{{ sections.find(item => item.title === section)?.label }}</h2>
      <AccountProfile v-if="open" v-show="section === 'Profile'" :user="user" />
      <div v-if="section === 'Appearance'" class="flex flex-wrap items-center justify-between gap-4">
        <div class="text-sm">
          <h3 class="font-medium">Theme</h3>
          <p class="mt-1 text-muted">System follows your device’s appearance.</p>
        </div>
        <div class="everyplace-segment" role="group" aria-label="Theme">
          <button
            v-for="theme in themes" :key="theme.value" type="button"
            :aria-pressed="colorMode.preference === theme.value"
            @click="colorMode.preference = theme.value"
          >{{ theme.label }}</button>
        </div>
      </div>
      <template v-else-if="section === 'Account'">
        <p class="truncate text-sm text-muted">{{ user.email }}</p>
        <LoadError v-if="error" class="mt-6" title="Couldn’t load your sign-in methods" :loading="pending" @retry="refresh()" />
        <template v-else>
        <section class="mt-6">
          <div class="flex items-center justify-between gap-3">
            <h3 class="text-sm font-semibold text-highlighted">Passkeys</h3>
            <UiButton size="sm" variant="outline" class="rounded-full" icon="i-lucide-plus" label="Add passkey" :loading="busy === 'add'" @click="addPasskey" />
          </div>

          <ul class="mt-4 space-y-4">
            <li v-if="pending && !data"><UiSkeleton class="h-5 w-1/2" /></li>
            <li v-else-if="!passkeys.length" class="text-sm text-muted">No passkeys yet.</li>
            <li v-for="passkey in passkeys" :key="passkey.id" class="flex items-center gap-3">
              <UiIcon name="i-lucide-fingerprint" class="shrink-0 text-muted" />
              <div class="min-w-0 flex-1">
                <UiInlineEdit
                  :model-value="passkey.name ?? ''" :save="(name: string) => saveRename(passkey.id, name)"
                  label="Passkey name" placeholder="Passkey" required class="text-sm text-highlighted"
                />
                <p class="text-xs text-muted">{{ added(passkey.createdAt) }}{{ passkey.deviceType === "multiDevice" ? " · Synced" : "" }}</p>
              </div>
              <UiTooltip v-slot="{ trigger }" :text="waysIn <= 1 ? 'Add another way in before removing this one' : 'Remove passkey'">
                <UiButton v-bind="trigger" size="sm" variant="ghost" icon="i-lucide-trash-2" aria-label="Remove passkey" :disabled="waysIn <= 1" :loading="busy === passkey.id" @click="removePasskey(passkey.id)" />
              </UiTooltip>
            </li>
          </ul>
          <AccountLostPasskey
            v-if="passkeys.length && linked.some(provider => provider.connected)" class="mt-4"
            :email="user.email" :providers="linked.filter(provider => provider.connected && provider.available)" :back="lostPasskey" @removed="refresh()"
          />
        </section>

        <section class="mt-6">
          <h3 class="text-sm font-semibold text-highlighted">Connected accounts</h3>
          <ul class="mt-4 space-y-4">
            <li v-for="provider in linked" :key="provider.id" class="flex items-center gap-3">
              <AccountProviderIcon :provider="provider.id" />
              <span class="flex-1 text-sm text-highlighted">{{ provider.label }}</span>
              <UiBadge v-if="provider.connected" size="sm" variant="subtle" class="rounded-full" icon="i-lucide-check" label="Connected" />
              <UiBadge v-else-if="!provider.available" size="sm" variant="outline" class="rounded-full" label="Not set up" />
              <UiButton v-else size="sm" variant="outline" class="rounded-full" label="Connect" :loading="busy === provider.id" @click="connect(provider.id)" />
            </li>
          </ul>
        </section>
        </template>
        <AccountConsoleLink v-if="open" :user="user" />
        <UiButton class="mt-6" variant="outline" icon="i-mingcute-exit-line" label="Sign out" @click="emit('logout')" />
        <section v-if="data?.agents.length" class="mt-6">
          <h3 class="text-sm font-medium">Authorized agents</h3>
          <div v-for="agent in data.agents" :key="agent.id" class="flex items-center justify-between gap-3 py-2">
            <span class="break-all text-xs text-muted">Client ID {{ agent.clientId }}</span>
            <UiButton variant="outline" size="sm" label="Disconnect" @click="disconnect(agent.id)" />
          </div>
        </section>
      </template>
    </template>
  </UiModal>
</template>
