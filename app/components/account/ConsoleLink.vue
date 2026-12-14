<script setup lang="ts">
const props = defineProps<{ user: SessionUser }>()
const { data, error, refresh } = useFetch("/api/console-link", { server: false, key: `console-link-${props.user.id}` })
const link = computed(() => data.value?.link)
const email = ref("")
const busy = ref(false)
const toast = useToast()

async function changeAccess() {
  busy.value = true
  try {
    await $fetch("/api/console-link", {
      method: "POST",
      body: link.value ? { action: "revoke", id: link.value.id } : { action: "request", email: email.value },
    })
    email.value = ""
  } catch {
    toast.add({ title: "Couldn't update Console access", description: "Check that both addresses are verified and try again.", color: "error" })
  } finally {
    busy.value = false
    await refresh()
  }
}
</script>

<template>
  <section class="mt-8 space-y-3">
    <h3 class="text-sm font-semibold text-highlighted">ViteHub Console</h3>
    <UiButton v-if="error" label="Retry loading access" variant="outline" size="sm" @click="refresh()" />
    <UiSkeleton v-else-if="!data" class="h-5 w-1/2" />
    <template v-else-if="link">
      <p v-if="link.connected" class="break-all text-sm">ViteHub Console access granted to {{ link.email }}.</p>
      <p v-else class="text-sm text-muted">
        In ViteHub MCP, sign in as <strong>{{ link.email }}</strong> and approve
        <code>everyplace.link-console</code> for <strong>{{ user.email }}</strong>
        before {{ new Date(link.expiresAt).toLocaleTimeString() }}.
      </p>
      <div class="flex gap-2">
        <UiButton v-if="!link.connected" variant="outline" size="sm" label="Check status" @click="refresh()" />
        <UiButton :label="link.connected ? 'Revoke access' : 'Cancel request'" variant="outline" size="sm" :loading="busy" @click="changeAccess" />
      </div>
    </template>
    <form v-else class="space-y-3" @submit.prevent="changeAccess">
      <p class="text-sm text-muted">
        If Console uses a different email, enter your verified Console address. After you accept in ViteHub MCP, that account can read and change all your workspaces through MCP and supported versions of the ViteHub CLI.
      </p>
      <UiInput v-model="email" type="email" required placeholder="Console email" aria-label="Console email" class="w-full" />
      <UiButton type="submit" size="sm" variant="outline" label="Request link" :loading="busy" :disabled="!email.trim() || email.trim().toLowerCase() === user.email" />
    </form>
  </section>
</template>
