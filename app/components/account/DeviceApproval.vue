<script setup lang="ts">
import type { ConsentWorkspace } from "~/utils/consent-access"
import { SKILLS_ONLY_SCOPE } from "../../../shared/device-pairing"
import LoadError from "../everyplace/LoadError.vue"

defineProps<{ email: string }>()
const auth = useAuthClient()
const userCode = (useRequestURL().searchParams.get("user_code") ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase()
const shown = userCode.length === 8 ? `${userCode.slice(0, 4)}-${userCode.slice(4)}` : userCode
const mounted = useMounted()
const request = ref<"checking" | "ready" | "invalid" | "failed">(userCode ? "checking" : "invalid")
const pending = ref(false)
const problem = ref("")
const finished = ref<"approved" | "denied">()
const workspaceId = ref("")
const skillsOnly = ref(false)
const { send, noPasskey } = useDecision()
// The computer keeps to skills once it asked for that, whatever is approved here, so the box only shows it.
const asked = ref(false)
const { data: listed, error: listFailed, refresh } = await useFetch<{ workspaces: ConsentWorkspace[] }>("/api/workspaces/access")
const workspaces = computed(() => listed.value?.workspaces ?? [])
watchEffect(() => { if (!workspaceId.value) workspaceId.value = workspaces.value[0]?.id ?? "" })

// Opening the code claims it for this session, so only this browser can approve or deny it.
async function open() {
  if (!userCode) return
  request.value = "checking"
  const { data, error } = await auth.device({ query: { user_code: userCode } }).catch(() => ({ data: null, error: null }))
  if (data?.scope === SKILLS_ONLY_SCOPE) skillsOnly.value = asked.value = true
  // Only a 400 says that the code is unknown or expired.
  request.value = data ? "ready" : error?.status === 400 ? "invalid" : "failed"
}
onMounted(open)

async function approve() {
  if (pending.value || !workspaceId.value) return
  pending.value = true
  problem.value = ""
  try {
    await send("/api/device/approve", { userCode, workspaceId: workspaceId.value, skillsOnly: skillsOnly.value })
    finished.value = "approved"
  } catch (error) {
    problem.value = problemText(error)
  } finally {
    pending.value = false
  }
}

async function deny() {
  if (pending.value) return
  pending.value = true
  problem.value = ""
  try {
    const { error } = await auth.device.deny({ userCode })
    if (error) problem.value = problemText({ data: { message: error.error_description } })
    else finished.value = "denied"
  } catch (error) {
    problem.value = problemText(error)
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <main class="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-4 px-5 py-8 text-sm leading-relaxed">
    <h1 class="text-2xl font-semibold">Add a computer</h1>
    <p v-if="request === 'invalid'" role="alert">This link is invalid or has expired. Run <code>everyplace pair</code> on the computer again.</p>
    <LoadError v-else-if="request === 'failed'" title="Couldn’t check this link" @retry="open" />
    <p v-else-if="finished === 'approved'" role="status">Approved. The computer joins in a few seconds. You can close this page.</p>
    <p v-else-if="finished === 'denied'" role="status">Denied. The computer was not added.</p>
    <template v-else>
      <p class="break-words">You’re signed in as <strong>{{ email }}</strong>. Approve only a computer you are using right now.</p>
      <div class="rounded-lg bg-muted p-4">
        <p class="text-xs text-muted">The computer shows this code</p>
        <p class="font-mono text-3xl font-semibold tracking-[0.2em] tabular-nums">{{ shown }}</p>
      </div>
      <label v-if="workspaces.length" class="flex flex-wrap items-center justify-between gap-2">
        <span>Add it to</span>
        <select v-model="workspaceId" class="rounded-lg border border-default bg-default px-2 py-1.5" :disabled="pending">
          <option v-for="workspace in workspaces" :key="workspace.id" :value="workspace.id">{{ workspace.name }}</option>
        </select>
      </label>
      <LoadError v-else-if="listFailed" title="Couldn’t load your profiles" @retry="refresh()" />
      <p v-else class="text-muted">Set up a profile in Everyplace first, then run <code>everyplace pair</code> again.</p>
      <label class="flex items-start gap-2">
        <UiCheckbox v-model="skillsOnly" class="mt-0.5" :disabled="pending || asked" />
        <span>
          <strong class="font-medium">Skills only</strong>
          <span class="block text-xs text-muted">Keep MCP connections, instructions, scripts and model settings off this computer.<template v-if="asked"> The computer asked for this. You can change it later in its settings.</template></span>
        </span>
      </label>
      <p v-if="problem" role="alert">{{ problem }}</p>
      <div class="flex justify-end gap-2">
        <UiButton label="Deny" variant="outline" :disabled="!mounted || pending || request !== 'ready'" @click="deny" />
        <UiButton :label="noPasskey && !skillsOnly ? 'Add a passkey and approve' : 'Approve'" :disabled="!mounted || pending || request !== 'ready' || !workspaceId" :loading="pending" @click="approve" />
      </div>
    </template>
    <a class="underline" href="/">Back to Everyplace</a>
  </main>
</template>
