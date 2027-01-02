<script setup lang="ts">
import { skillFiles } from "../../utils/skill-review"
import type { SkillLibrary, SkillRelease, SkillUpdates } from "../../../shared/skill-releases"
import { cliPrefix } from "../../utils/action-prompt"
import type { WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: []; accepted: [itemId: string]; loaded: [skills: SkillUpdates["skills"]] }>()
const { run, pending, error } = useSkillActions(props.workspace.id)
const preview = shallowRef<{ id: string; release: SkillRelease }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive
const open = ref(false)
const library = shallowRef<SkillLibrary>()
const scope = ref("")
const issued = shallowRef<{ token: string; id: string }>()
const revoking = ref("")
const skill = computed(() => library.value?.skills.find(s => s.itemId === scope.value))

const count = ref(0)
let asked = 0
/** The badge and the update marks. The whole library loads with the dialog. */
async function check() {
  if (open.value) return load()
  const turn = ++asked
  const result = await $fetch<SkillUpdates>(`/api/workspaces/${props.workspace.id}/skills`).catch(() => undefined)
  if (!result || turn !== asked) return
  count.value = result.invitations
  emit("loaded", result.skills)
}
async function load() {
  const result = await run<SkillLibrary>({ action: "list" })
  if (result) {
    asked++
    library.value = result
    count.value = result.invitations.length
    emit("loaded", result.skills)
  }
}
onMounted(check)
// Invitations and upstream releases can change outside this workspace.
useEventListener("focus", check)
watch(() => `${props.workspace.id}:${props.workspace.revision}`, () => { if (!open.value) check() })
watch(open, visible => {
  issued.value = undefined
  preview.value = undefined
  revoking.value = ""
  scope.value = ""
  if (visible) load()
})
async function review(invitationId: string) {
  preview.value = undefined
  const release = await run<SkillRelease>({ action: "preview", invitationId })
  if (release) preview.value = { id: invitationId, release }
}
async function accept() {
  if (!preview.value) return
  const { id, release } = preview.value
  const result = await run<{ itemId: string }>({ action: "accept", invitationId: id, version: release.version })
  if (!result) return
  open.value = false
  emit("accepted", result.itemId)
}
async function decline(invitationId: string) {
  if (!await run({ action: "decline", invitationId })) return
  preview.value = undefined
  await load()
}
async function issue() {
  const result = await run<{ token: string; id: string }>({ action: "token", itemId: scope.value || undefined })
  if (!result) return
  if (open.value) issued.value = result
  if (scope.value) emit("refresh")
  await load()
}
async function revoke() {
  if (!await run({ action: "revoke-token", tokenId: revoking.value })) return
  if (issued.value?.id === revoking.value) issued.value = undefined
  revoking.value = ""
  await load()
}
</script>

<template>
  <UiButton class="justify-start!" variant="ghost" size="sm" :disabled="!!pending" :label="count ? `Invitations and CLI · ${count}` : 'Invitations and CLI'" icon="i-lucide-users" @click="open = true" />
  <LazyUiModal v-if="open" v-model:open="open" title="Invitations and CLI" :description="`Manage skill access for ${workspace.name}.`">
    <template #body>
      <p v-if="error" class="mb-3 text-sm text-error" role="alert">{{ error }}</p>
      <p v-if="!library && pending" role="status" class="text-sm text-muted">Loading…</p>
      <fieldset v-if="library" :disabled="!!pending" class="min-w-0 space-y-5 text-sm wrap-anywhere">
        <section>
          <h3 class="font-medium">Shared with me</h3>
          <p v-if="!library.invitations.length" class="mt-1 text-muted">No pending invitations.</p>
          <div v-for="invite in library.invitations" :key="invite.id" class="space-y-2 py-2">
            <div class="flex flex-wrap items-center gap-2">
              <div class="min-w-36 flex-1">
                <p v-if="preview?.id === invite.id" class="font-mono text-sm">{{ preview.release.name }} · v{{ preview.release.version }}</p>
                <p v-else class="font-mono text-sm">{{ invite.name }} · v{{ invite.version }}</p>
                <p class="text-xs text-muted">{{ invite.from }} · Can {{ invite.role }}</p>
              </div>
              <UiButton label="Decline" size="sm" variant="ghost" @click="decline(invite.id)" />
              <UiButton label="Review files" size="sm" variant="outline" @click="review(invite.id)" />
            </div>
            <template v-if="preview?.id === invite.id">
              <div v-for="[path, contents] in skillFiles(preview.release)" :key="path" class="space-y-1">
                <p class="font-mono text-xs">{{ path }}</p>
                <pre class="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">{{ contents }}</pre>
              </div>
              <p class="text-xs text-muted">This pins v{{ preview.release.version }}. Choose Computers after accepting to install it.</p>
              <UiButton :label="`Accept in ${workspace.name}`" class="max-w-full truncate" @click="accept" />
            </template>
          </div>
        </section>

        <section class="space-y-2 border-t border-default pt-4">
          <h3 class="font-medium">CLI and agent access</h3>
          <form v-if="!issued" v-memo="[library, scope, workspace.name, pending]" class="space-y-2" @submit.prevent="issue">
            <label class="block text-xs text-muted" for="skill-scope">Token permissions</label>
            <select id="skill-scope" v-model="scope" data-slot="select-trigger" class="pointer-coarse:min-h-11">
              <option value="">Manage all skills in {{ workspace.name }}</option>
              <option v-for="s in library.skills" :key="s.itemId" :value="s.itemId">Read only · {{ s.name }}</option>
            </select>
            <p class="text-xs text-muted">{{ scope ? "For an agent that reads this skill’s releases." : "The CLI can publish and share skills on your behalf." }}</p>
            <UiButton type="submit" variant="outline" :loading="pending === 'token'" label="Create token" />
          </form>
          <div v-else class="space-y-2">
            <label for="issued-token">Save this token now. You won’t see it again.</label>
            <UiInput id="issued-token" :model-value="issued.token" readonly class="w-full font-mono" @focus="($event.target as HTMLInputElement).select()" />
            <p v-if="skill">Use this Bearer token to read a release. Append <code>/mcp</code> for MCP access.</p>
            <p v-else>Set <code>EVERYPLACE_SKILLS_TOKEN</code> in your shell. Then run</p>
            <code v-if="skill || archive" class="block rounded-md bg-muted p-3 text-xs select-all">{{ skill ? `${origin}/api/skills/${skill.itemId}/releases/${skill.version}` : `${cliPrefix(origin, archive)} skills list --profile ${workspace.id} --server ${origin}` }}</code>
            <p v-else class="text-sm text-muted">The CLI archive is not available on this deployment.</p>
            <UiButton label="Done" @click="issued = undefined" />
          </div>
        </section>

        <section v-if="library.tokens.length">
          <h3 class="font-medium">Active tokens</h3>
          <div v-for="token in library.tokens" :key="token.id" v-memo="[token, library, revoking === token.id]" class="flex flex-wrap items-center gap-2 py-2">
            <div class="min-w-32 flex-1">
              <p>{{ token.itemId ? library.skills.find(s => s.itemId === token.itemId)?.name ?? "Read only" : "Manage skills" }}</p>
              <p class="text-xs text-muted">{{ new Date(token.createdAt).toLocaleDateString() }} · {{ token.id.slice(-8) }}</p>
            </div>
            <template v-if="revoking === token.id">
              <UiButton size="sm" label="Cancel" variant="ghost" @click="revoking = ''" />
              <UiButton size="sm" color="error" label="Revoke token" @click="revoke" />
            </template>
            <UiButton v-else size="sm" variant="ghost" label="Revoke" @click="revoking = token.id" />
          </div>
        </section>
      </fieldset>
    </template>
  </LazyUiModal>
</template>
