<script setup lang="ts">
defineProps<{ email: string }>()
const auth = useAuthClient()
const params = useRequestURL().searchParams
const target = URL.parse(params.get("redirect_uri") ?? "")
const clientId = params.get("client_id")
const valid = clientId && target && params.has("sig")
const mounted = useMounted()
const pending = ref(false)
const failed = ref(false)

async function answer(accept: boolean) {
  pending.value = true
  try {
    const { data, error } = await auth.oauth2.consent({ accept })
    if (error || !data?.url) failed.value = true
  } catch {
    failed.value = true
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <main class="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-5 px-6 text-sm leading-relaxed">
    <h1 class="text-2xl font-semibold">Connect an agent to Everyplace</h1>
    <p v-if="!valid || failed" role="alert">This request is invalid or has expired. Start again from your agent.</p>
    <template v-else>
      <p class="break-words">You’re signed in as <strong>{{ email }}</strong>. Only continue if you started this request and trust the destination.</p>
      <div class="rounded-lg bg-muted p-4 break-all">
        <p>Return to <strong>{{ target?.host || target?.protocol }}</strong></p>
        <p class="text-xs text-muted">Client ID {{ clientId }}</p>
      </div>
      <p>This agent can read skills, instructions, connection names and paired computer details in every workspace where you enable agent access, now or later. Computer details include names, online and last-seen status, which computer is primary, skill counts, model routing categories and Doctor reports. Reports include resource readings, instruction file status, memory file counts and MCP registration counts. It can read shared daily totals only where you also allow connector usage access. Where you allow publishing, it can create and edit skills on all paired computers and request new checks.</p>
      <p class="text-muted">This can include profile access and access while signed out. Disconnect the agent in Account.</p>
      <div class="flex justify-end gap-2">
        <UiButton label="Deny" variant="outline" :disabled="!mounted || pending" @click="answer(false)" />
        <UiButton label="Allow access" :disabled="!mounted" :loading="pending" @click="answer(true)" />
      </div>
    </template>
    <a class="underline" href="/">Back to Everyplace</a>
  </main>
</template>
