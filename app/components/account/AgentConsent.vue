<script setup lang="ts">
import { accessLevels, answerConsent, nothingEnabled, type Access, type ConsentWorkspace } from "~/utils/consent-access"
import { ASK_SCOPE, readOnlyScope } from "#shared/service-scope"
import { problemText } from "~/utils/services"
import { passkeyClient } from "@better-auth/passkey/client"
import { createAuthClient } from "vite-hub/auth/vue"
const { services = false } = defineProps<{ email: string; services?: boolean }>()
const auth = useAuthClient()
const params = useRequestURL().searchParams
const target = URL.parse(params.get("redirect_uri") ?? "")
const onThisComputer = ["localhost", "127.0.0.1", "[::1]"].includes(target?.hostname ?? "")
const clientId = params.get("client_id")
const valid = clientId && target && params.has("sig")
const asked = params.get("scope") ?? ""
/** Whether the client can ask for changes in online services, if the person agrees. */
const canAsk = services && asked.split(" ").includes(ASK_SCOPE)
const readingScope = readOnlyScope(asked)
const onlyRead = ref(false)
const jobs = [{ value: false, label: "Read, and ask me before each change" }, { value: true, label: "Only read. I send any change myself" }]
const mounted = useMounted()
const pending = ref(false)
const settingUp = ref(false)
const setupFailed = ref(false)
const failed = ref(false)
const unconfirmed = ref(false)
const saveFailed = ref(false)
const accessMayHaveChanged = ref(false)
/** Why the person has to use their passkey first, when they did not do it yet. */
const passkeyFirst = ref("")
// On this page the other client takes every sign-in as the answer to the assistant, and leaves before the person answered.
const { confirmed, noPasskey } = useDecision(createAuthClient({ plugins: [passkeyClient()] }))
const allowLabel = computed(() => !services ? "Allow access" : noPasskey.value ? "Add a passkey and connect" : "Connect")
const { data: listed, status, refresh } = await useFetch<{ workspaces: ConsentWorkspace[] }>("/api/workspaces/access")
const workspaces = computed(() => status.value === "success" ? listed.value?.workspaces : undefined)
const choices = ref<Record<string, Access>>({})
const choice = (workspace: ConsentWorkspace) => choices.value[workspace.id] ?? workspace.access

const ready = computed(() => !!workspaces.value && (services || workspaces.value.length > 0))
const libraryOff = computed(() => nothingEnabled(workspaces.value ?? [], choices.value))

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
  if (unconfirmed.value || pending.value || settingUp.value || (accept && (!ready.value || (canAsk && onlyRead.value && !readingScope)))) return
  pending.value = true
  saveFailed.value = false
  passkeyFirst.value = ""
  try {
    const result = await answerConsent({
      accept,
      workspaces: workspaces.value,
      choices: choices.value,
      profilesOptional: services,
      save: (id, access) => {
        accessMayHaveChanged.value = true
        return $fetch(`/api/workspaces/${id}/access`, { method: "POST", body: { access } })
      },
      consent: accept => confirmed(async () => {
        const answer = await auth.oauth2.consent(accept && canAsk && onlyRead.value ? { accept, scope: readingScope } : { accept })
        if (answer.error && "passkey" in answer.error) throw Object.assign(new Error(answer.error.message), { data: { message: answer.error.message, data: answer.error } })
        return answer
      }),
    })
    if (result === "load-failed") return
    if (result === "save-failed") {
      saveFailed.value = true
      choices.value = {}
      await refresh()
    } else if (result.error?.status === 400) failed.value = true
    else if (!result.data?.url) unconfirmed.value = true
  } catch (error) {
    if ((error as { data?: unknown }).data) {
      // The next click compares with what is saved now.
      if (accessMayHaveChanged.value) await refresh()
      passkeyFirst.value = `${problemText(error)} ${accessMayHaveChanged.value ? "Your assistant is not connected yet, but the profile access you chose is already saved." : "Nothing happened yet."}`
    } else unconfirmed.value = true
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <main class="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-4 px-5 py-8 text-sm leading-relaxed">
    <h1 class="text-2xl font-semibold">{{ services ? "Connect your assistant to Everyplace?" : "Connect an agent to Everyplace" }}</h1>
    <template v-if="!valid || failed">
      <p role="alert">This request is invalid or has expired. Start again from your agent.</p>
      <p v-if="accessMayHaveChanged">Profile access changes may already be in effect for agents you previously authorized. Review Agent access under Library settings.</p>
    </template>
    <p v-else-if="unconfirmed" role="alert">We couldn’t confirm your answer. Review connected agents in Settings under Sign-in before you reload and try again.{{ accessMayHaveChanged ? " Some profile access changes may already be in effect." : "" }}</p>
    <template v-else>
      <template v-if="services">
        <p class="wrap-anywhere">You’re signed in as <strong>{{ email }}</strong>. Continue only if you just gave your assistant the text from Everyplace, or asked it to connect. You go back to <strong>{{ onThisComputer ? "a program on this computer" : target?.host || target?.protocol }}</strong>.</p>
        <fieldset v-if="canAsk" :disabled="pending">
          <legend class="text-base font-semibold">What may it do in your online services?</legend>
          <label v-for="choice in jobs" :key="choice.label" class="flex min-h-11 cursor-pointer items-center gap-3">
            <input v-model="onlyRead" type="radio" name="services" :disabled="choice.value && !readingScope" class="size-4 shrink-0 accent-current" :value="choice.value" />{{ choice.label }}
          </label>
        </fieldset>
        <p v-else>It can only read your online services. You send any change yourself.</p>
        <p v-if="canAsk && !readingScope">For read-only access, ask your assistant to reconnect and include a basic permission such as openid.</p>
        <p>It only reaches the services that you connect, and only after you allow it there.</p>
      </template>
      <template v-else>
        <p class="break-words">You’re signed in as <strong>{{ email }}</strong>. Only continue if you started this request and trust the destination.</p>
        <div class="rounded-lg bg-muted p-4 break-all">
          <p>Return to <strong>{{ target?.host || target?.protocol }}</strong></p>
          <p class="text-xs text-muted">Client ID {{ clientId }}</p>
        </div>
      </template>
      <!-- With online services on, most people come for those, so the library stays folded until something in it is shared. -->
      <component :is="services ? 'details' : 'div'" v-if="!services || workspaces" class="space-y-4" :open="workspaces?.some(({ access }) => access !== 'off') || undefined">
      <summary v-if="services" class="min-h-11 cursor-pointer py-3">{{ libraryOff ? "It can’t see your library unless you enable agent access in a profile later" : "It can see your Everyplace library" }}</summary>
      <div class="space-y-2">
        <h2 class="text-base font-semibold">What this agent can access</h2>
        <p>This agent can read skills, instructions, connection names and paired computer details in every profile where you enable agent access, now or later. Computer details include names, online and last-seen status, which computer is primary, skill counts, model routing categories and Doctor reports.</p>
        <p>Reports include resource readings, instruction file status, memory file counts and MCP registration counts. It can read shared daily totals only where you also allow connector usage access.</p>
        <p>Where you allow publishing, it can create and edit skills on all paired computers, request new checks and change profile logos and computer images.</p>
      </div>
      <fieldset v-if="workspaces?.length" class="space-y-2" :disabled="pending">
        <legend class="text-base font-semibold">Agent access by profile</legend>
        <p class="text-muted">Access is set per profile and applies to every agent you authorize, including ones you connect later. Your choices save when you click {{ allowLabel }}.</p>
        <label v-for="workspace in workspaces" :key="workspace.id" class="flex flex-wrap items-center justify-between gap-2">
          <span class="min-w-0 break-words">{{ workspace.name }}</span>
          <select class="rounded-lg border border-default bg-default px-2 py-1.5" :value="choice(workspace)" @change="choices[workspace.id] = ($event.target as HTMLSelectElement).value as Access">
            <option v-for="level in accessLevels" :key="level.value" :value="level.value">{{ level.label }}</option>
          </select>
        </label>
        <p v-if="nothingEnabled(workspaces, choices)" class="text-muted">Every profile is off, so the agent will see nothing until you enable one.</p>
      </fieldset>
      </component>
      <div v-if="workspaces?.length === 0 && !services" class="space-y-2">
        <p class="text-muted">Set up Personal to choose agent access. Access starts off.</p>
        <p v-if="setupFailed" role="alert">Couldn’t set up Personal. Try again before allowing access.</p>
        <UiButton label="Set up Personal" variant="outline" :disabled="!mounted || pending || settingUp" :loading="settingUp" @click="setUpWorkspaces" />
      </div>
      <p v-else-if="status === 'pending'">Loading profile access…</p>
      <div v-else-if="!workspaces">
        <p role="alert">Couldn’t load profile access. Try again before allowing access.</p>
        <UiButton label="Retry" variant="outline" :disabled="!mounted || pending || settingUp" @click="refresh()" />
      </div>
      <p v-if="saveFailed" role="alert">The agent was not authorized. Some changes may already be in effect for agents you previously authorized. Review the current levels before trying again.</p>
      <p class="text-muted">{{ services ? "It gets your name and email, and stays connected when you sign out. You can disconnect it in Settings, under Sign-in." : "This can include access to your account details and access while signed out. Disconnect the agent in Settings, under Sign-in." }}</p>
      <p v-if="passkeyFirst" role="alert">{{ passkeyFirst }}</p>
      <div class="flex justify-end gap-2">
        <UiButton :label="services ? 'Cancel' : 'Deny'" variant="outline" :disabled="!mounted || pending || settingUp" @click="answer(false)" />
        <UiButton :label="services && pending ? 'Connecting…' : allowLabel" :disabled="!mounted || pending || settingUp || !ready" :loading="pending" @click="answer(true)" />
      </div>
    </template>
    <a class="underline" href="/">Back to Everyplace</a>
  </main>
</template>
