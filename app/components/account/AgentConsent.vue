<script setup lang="ts">
import { accessLevels, answerConsent, nothingEnabled, type Access, type ConsentWorkspace } from "~/utils/consent-access"
defineProps<{ email: string }>()
const auth = useAuthClient()
const params = useRequestURL().searchParams
const target = URL.parse(params.get("redirect_uri") ?? "")
const clientId = params.get("client_id")
const valid = clientId && target && params.has("sig")
const mounted = useMounted()
const pending = ref(false)
const settingUp = ref(false)
const setupFailed = ref(false)
const failed = ref(false)
const saveFailed = ref(false)
const accessMayHaveChanged = ref(false)
const { data: listed, status, refresh } = await useFetch<{ workspaces: ConsentWorkspace[] }>("/api/workspaces/access")
const workspaces = computed(() => status.value === "success" ? listed.value?.workspaces : undefined)
const choices = ref<Record<string, Access>>({})
const choice = (workspace: ConsentWorkspace) => choices.value[workspace.id] ?? workspace.access

async function setUpWorkspaces() {
  if (pending.value || settingUp.value || workspaces.value?.length !== 0) return
  settingUp.value = true
  setupFailed.value = false
  try {
    await $fetch("/api/workspaces/initialize", { method: "POST" })
    await refresh()
  } catch {
    setupFailed.value = true
  } finally {
    settingUp.value = false
  }
}

async function answer(accept: boolean) {
  if (pending.value || settingUp.value || (accept && !workspaces.value?.length)) return
  pending.value = true
  saveFailed.value = false
  try {
    const result = await answerConsent({
      accept,
      workspaces: workspaces.value,
      choices: choices.value,
      save: (id, access) => {
        accessMayHaveChanged.value = true
        return $fetch(`/api/workspaces/${id}/access`, { method: "POST", body: { access } })
      },
      consent: accept => auth.oauth2.consent({ accept }),
    })
    if (result === "load-failed") return
    if (result === "save-failed") {
      saveFailed.value = true
      choices.value = {}
      await refresh()
    } else if (result.error || !result.data?.url) failed.value = true
  } catch {
    failed.value = true
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <main class="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-4 px-5 py-8 text-sm leading-relaxed">
    <h1 class="text-2xl font-semibold">Connect an agent to Everyplace</h1>
    <template v-if="!valid || failed">
      <p role="alert">This request is invalid or has expired. Start again from your agent.</p>
      <p v-if="accessMayHaveChanged">Profile access changes may already be in effect for agents you previously authorized. Review Agent access under Library settings.</p>
    </template>
    <template v-else>
      <p class="break-words">You’re signed in as <strong>{{ email }}</strong>. Only continue if you started this request and trust the destination.</p>
      <div class="rounded-lg bg-muted p-4 break-all">
        <p>Return to <strong>{{ target?.host || target?.protocol }}</strong></p>
        <p class="text-xs text-muted">Client ID {{ clientId }}</p>
      </div>
      <div class="space-y-2">
        <h2 class="text-base font-semibold">What this agent can access</h2>
        <p>This agent can read skills, instructions, connection names and paired computer details in every profile where you enable agent access, now or later. Computer details include names, online and last-seen status, which computer is primary, skill counts, model routing categories and Doctor reports.</p>
        <p>Reports include resource readings, instruction file status, memory file counts and MCP registration counts. It can read shared daily totals only where you also allow connector usage access.</p>
        <p>Where you allow publishing, it can create and edit skills on all paired computers, request new checks and change profile logos and computer images.</p>
      </div>
      <fieldset v-if="workspaces?.length" class="space-y-2" :disabled="pending">
        <legend class="text-base font-semibold">Agent access by profile</legend>
        <p class="text-muted">Access is set per profile and applies to every agent you authorize, including ones you connect later. Your choices save when you click Allow access.</p>
        <label v-for="workspace in workspaces" :key="workspace.id" class="flex flex-wrap items-center justify-between gap-2">
          <span class="min-w-0 break-words">{{ workspace.name }}</span>
          <select class="rounded-lg border border-default bg-default px-2 py-1.5" :value="choice(workspace)" @change="choices[workspace.id] = ($event.target as HTMLSelectElement).value as Access">
            <option v-for="level in accessLevels" :key="level.value" :value="level.value">{{ level.label }}</option>
          </select>
        </label>
        <p v-if="nothingEnabled(workspaces, choices)" class="text-muted">Every profile is off, so the agent will see nothing until you enable one.</p>
      </fieldset>
      <div v-else-if="workspaces" class="space-y-2">
        <p class="text-muted">Set up Personal to choose agent access. Access starts off.</p>
        <p v-if="setupFailed" role="alert">Couldn’t set up Personal. Try again before allowing access.</p>
        <UiButton label="Set up Personal" variant="outline" :disabled="!mounted || pending || settingUp" :loading="settingUp" @click="setUpWorkspaces" />
      </div>
      <p v-else-if="status === 'pending'">Loading profile access…</p>
      <div v-else>
        <p role="alert">Couldn’t load profile access. Try again before allowing access.</p>
        <UiButton label="Retry" variant="outline" :disabled="!mounted || pending || settingUp" @click="refresh()" />
      </div>
      <p v-if="saveFailed" role="alert">The agent was not authorized. Some changes may already be in effect for agents you previously authorized. Review the current levels before trying again.</p>
      <p class="text-muted">This can include access to your account details and access while signed out. Disconnect the agent in Settings, under Sign-in.</p>
      <div class="flex justify-end gap-2">
        <UiButton label="Deny" variant="outline" :disabled="!mounted || pending || settingUp" @click="answer(false)" />
        <UiButton label="Allow access" :disabled="!mounted || pending || settingUp || !workspaces?.length" :loading="pending" @click="answer(true)" />
      </div>
    </template>
    <a class="underline" href="/">Back to Everyplace</a>
  </main>
</template>
