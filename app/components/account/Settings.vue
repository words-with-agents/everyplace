<script setup lang="ts">
const open = defineModel<boolean>("open", { default: false })
const { user, providers } = defineProps<{ user: SessionUser; providers?: AuthProviders | null }>()
const emit = defineEmits<{ logout: [] }>()

const $auth = useAuthClient()
const toast = useToast()

interface Passkey {
  id: string
  name?: string | null
  createdAt?: string | Date | null
  deviceType?: string
}

// Read when the dialog opens, so a passkey added elsewhere shows up the next time.
const { data, pending, refresh } = useAsyncData(
  `loadout-account-${user.id}`,
  async () => {
    const [accounts, passkeys, consents] = await Promise.all([$auth.listAccounts(), $auth.passkey.listUserPasskeys(), $auth.oauth2.getConsents()])
    return {
      agents: consents.data ?? [],
      providerIds: new Set((accounts.data ?? []).map((account: { providerId: string }) => account.providerId)),
      passkeys: (passkeys.data ?? []) as Passkey[],
    }
  },
  { server: false, immediate: false },
)
watch(open, (isOpen) => isOpen && refresh(), { immediate: true })

const passkeys = computed(() => data.value?.passkeys ?? [])
const linked = computed(() => [
  { id: "github" as const, label: "GitHub", icon: "i-simple-icons-github", available: Boolean(providers?.github) },
  { id: "google" as const, label: "Google", icon: "i-simple-icons-google", available: Boolean(providers?.google) },
].map((provider) => ({ ...provider, connected: Boolean(data.value?.providerIds.has(provider.id)) })))
// The last way in can't be removed, or the account would lock itself out.
const waysIn = computed(() => passkeys.value.length + linked.value.filter((provider) => provider.connected).length)

const busy = ref<string | null>(null)

function fail(message: string) {
  toast.add({ title: message, color: "error", icon: "i-lucide-circle-alert" })
}

async function disconnect(id: string) {
  const { error } = await $auth.oauth2.deleteConsent({ id })
  if (error) return fail("Couldn't disconnect this agent.")
  await refresh()
}

async function addPasskey() {
  busy.value = "add"
  const result = await $auth.passkey.addPasskey({ name: passkeyDeviceName() }).catch((cause: Error) => ({ error: { message: cause.message } }))
  busy.value = null
  const failure = authErrorText(result?.error, "Couldn't add the passkey.")
  if (failure) return fail(failure)
  if (!result?.error) toast.add({ title: "Passkey added", icon: "i-lucide-check" })
  await refresh()
}

const renaming = ref<string | null>(null)
const draft = ref("")
function startRename(passkey: Passkey) {
  renaming.value = passkey.id
  draft.value = passkey.name ?? ""
}
async function saveRename(id: string) {
  // Enter submits and then blurs the field; only the first one saves.
  if (renaming.value !== id) return
  const name = draft.value.trim()
  renaming.value = null
  if (!name) return
  const { error } = await $auth.passkey.updatePasskey({ id, name })
  if (error) return fail(error.message || "Couldn't rename the passkey.")
  await refresh()
}

async function removePasskey(id: string) {
  busy.value = id
  const { error } = await $auth.passkey.deletePasskey({ id })
  busy.value = null
  if (error) return fail(error.message || "Couldn't remove the passkey.")
  await refresh()
}

async function connect(provider: "github" | "google") {
  busy.value = provider
  const { error } = await $auth.linkSocial({ provider, callbackURL: "/?account=1", errorCallbackURL: "/?account=1&auth_error=1" })
  if (error) {
    busy.value = null
    fail(error.message || "Couldn't start connecting.")
  }
}

const added = (date?: string | Date | null) =>
  date ? `Added ${new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date(date))}` : "Passkey"
</script>

<template>
  <UModal v-model:open="open" title="Account" description="How you sign in to Loadout." :ui="{ content: 'max-w-lg' }">
    <template #body>
      <div class="flex items-center gap-3">
        <UAvatar :src="user.image ?? undefined" :alt="user.name" size="lg" class="rounded-lg" />
        <div class="min-w-0">
          <p class="truncate text-sm font-medium text-highlighted">{{ user.name }}</p>
          <p class="truncate text-sm text-muted">{{ user.email }}</p>
        </div>
      </div>

      <section class="mt-6">
        <div class="flex items-center justify-between gap-3">
          <div>
            <h3 class="text-sm font-medium text-highlighted">Passkeys</h3>
            <p class="text-xs text-muted">Sign in with your fingerprint, face or device PIN.</p>
          </div>
          <UButton size="sm" color="neutral" variant="outline" class="rounded-full" icon="i-lucide-plus" label="Add passkey" :loading="busy === 'add'" @click="addPasskey" />
        </div>

        <ul class="mt-3 divide-y divide-default overflow-hidden rounded-lg border border-default">
          <li v-if="pending && !data" class="p-3"><USkeleton class="h-5 w-1/2" /></li>
          <li v-else-if="!passkeys.length" class="p-3 text-sm text-muted">No passkeys yet. Add one to sign in without GitHub or Google.</li>
          <li v-for="passkey in passkeys" :key="passkey.id" class="flex items-center gap-3 px-3 py-2.5">
            <UIcon name="i-lucide-fingerprint" class="size-4 shrink-0 text-muted" />
            <form v-if="renaming === passkey.id" class="min-w-0 flex-1" @submit.prevent="saveRename(passkey.id)">
              <UInput v-model="draft" size="sm" class="w-full" autofocus aria-label="Passkey name" @blur="saveRename(passkey.id)" @keydown.esc="renaming = null" />
            </form>
            <div v-else class="min-w-0 flex-1">
              <p class="truncate text-sm text-highlighted">{{ passkey.name || "Passkey" }}</p>
              <p class="text-xs text-muted">{{ added(passkey.createdAt) }}{{ passkey.deviceType === "multiDevice" ? " · Synced" : "" }}</p>
            </div>
            <UButton v-if="renaming !== passkey.id" size="xs" color="neutral" variant="ghost" icon="i-lucide-pencil" aria-label="Rename passkey" @click="startRename(passkey)" />
            <UTooltip :text="waysIn <= 1 ? 'Add another way in before removing this one' : 'Remove passkey'">
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-trash-2" aria-label="Remove passkey" :disabled="waysIn <= 1" :loading="busy === passkey.id" @click="removePasskey(passkey.id)" />
            </UTooltip>
          </li>
        </ul>
      </section>

      <section class="mt-6">
        <h3 class="text-sm font-medium text-highlighted">Connected accounts</h3>
        <ul class="mt-3 divide-y divide-default overflow-hidden rounded-lg border border-default">
          <li v-for="provider in linked" :key="provider.id" class="flex items-center gap-3 px-3 py-2.5">
            <UIcon :name="provider.icon" class="size-4 shrink-0" />
            <span class="flex-1 text-sm text-highlighted">{{ provider.label }}</span>
            <UBadge v-if="provider.connected" size="sm" color="neutral" variant="subtle" class="rounded-full" icon="i-lucide-check" label="Connected" />
            <UBadge v-else-if="!provider.available" size="sm" color="neutral" variant="outline" class="rounded-full" label="Not set up" />
            <UButton v-else size="xs" color="neutral" variant="outline" class="rounded-full" label="Connect" :loading="busy === provider.id" @click="connect(provider.id)" />
          </li>
        </ul>
      </section>
      <section v-if="data?.agents.length" class="mt-6">
        <h3 class="text-sm font-medium">Authorized agents</h3>
        <div v-for="agent in data.agents" :key="agent.id" class="flex items-center justify-between gap-3 py-2">
          <span class="break-all text-xs text-muted">Client ID {{ agent.clientId }}</span>
          <UButton color="neutral" variant="outline" size="sm" label="Disconnect" @click="disconnect(agent.id)" />
        </div>
      </section>
    </template>

    <template #footer>
      <div class="flex w-full justify-between gap-2">
        <UButton color="neutral" variant="ghost" icon="i-lucide-log-out" label="Sign out" @click="emit('logout')" />
        <UButton color="neutral" variant="outline" class="rounded-full" label="Done" @click="open = false" />
      </div>
    </template>
  </UModal>
</template>
