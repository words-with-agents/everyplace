<script setup lang="ts">
import type { OrganizationAction, OrganizationList, OrganizationMembers } from "../../../shared/organizations"
import type { SkillDetails, SkillLibrary, SkillRelease } from "../../../shared/skill-releases"
import { skillFiles } from "../../utils/skill-review"
import OrganizationPeople from "./OrganizationPeople.vue"
import OrganizationTokens from "./OrganizationTokens.vue"
import type { WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ installed: [itemId: string]; refresh: [] }>()
const { run, pending, error } = useSkillActions(props.workspace.id, "organizations")
const open = ref(false)
const list = shallowRef<OrganizationList>()
const slug = ref("")
const organization = computed(() => list.value?.organizations.find(org => org.slug === slug.value))
const count = computed(() => list.value?.invitations.length ?? 0)
const creating = ref(false)
const newSlug = ref("")
const section = ref("Skills")
const skills = shallowRef<SkillLibrary["skills"]>([])
const preview = shallowRef<SkillRelease>()
const members = shallowRef<OrganizationMembers>()
const issued = ref<string>()
const tabs = computed(() => {
  if (!organization.value) return ["CLI"]
  return organization.value.role === "member" ? ["Skills", "People", "CLI"] : ["Skills", "People", "Agents", "CLI"]
})

async function select(tab: string) {
  error.value = ""
  section.value = tab
  preview.value = undefined
  issued.value = undefined
  members.value = undefined
  if (tab === "CLI") return
  if (tab !== "People") {
    skills.value = []
    const result = await run<SkillLibrary>({ action: "skills", slug: slug.value, input: { action: "list" } })
    if (!result) return
    skills.value = result.skills
  }
  if (tab !== "Skills") members.value = await run<OrganizationMembers>({ action: "members", slug: slug.value })
}
async function load(preferred = slug.value, tab = "Skills") {
  const result = await run<OrganizationList>({ action: "list" })
  if (!result) return
  list.value = result
  slug.value = result.organizations.find(org => org.slug === preferred)?.slug ?? result.organizations[0]?.slug ?? ""
  if (!open.value) return
  creating.value = !slug.value
  await select(!slug.value ? "CLI" : tabs.value.includes(tab) ? tab : "Skills")
}
onMounted(() => load())
watch(open, visible => {
  issued.value = undefined
  newSlug.value = ""
  if (visible) load()
})
async function change(action: OrganizationAction) {
  if (action.action === "agent-token" || action.action === "cli-token") {
    const result = await run<{ token: string }>(action)
    if (open.value) issued.value = result?.token
    return
  }
  if (!await run(action)) return
  if (action.action === "create") {
    newSlug.value = ""
    return load(action.slug)
  }
  if (action.action === "accept") return load(list.value?.invitations.find(invite => invite.id === action.invitationId)?.slug)
  if (action.action === "remove" && action.memberId === members.value?.selfId) emit("refresh")
  if (action.action === "invite" || action.action === "cancel") return select("People")
  await load(slug.value, section.value)
}
async function review(itemId: string) {
  const result = await run<SkillDetails>({ action: "skills", slug: slug.value, input: { action: "show", itemId } })
  preview.value = result?.release
}
async function install(release: SkillRelease) {
  const result = await run<{ itemId: string }>({ action: "install", slug: slug.value, name: release.name, version: release.version })
  if (!result) return
  open.value = false
  emit("installed", result.itemId)
}
</script>

<template>
  <UiButton class="justify-start!" size="sm" variant="ghost" icon="i-lucide-building-2" :label="count ? `Organizations · ${count}` : 'Organizations'" @click="open = true" />
  <UiModal v-model:open="open" title="Organizations" description="Share skills with a team and choose which ones to install.">
    <template #body>
      <p v-if="pending && !list" role="status" class="text-sm text-muted">Loading…</p>
      <fieldset v-if="list" :disabled="!!pending" class="min-w-0 space-y-4 text-sm wrap-anywhere">
        <section v-if="count" class="space-y-2 border-b border-default pb-4">
          <h3 class="font-medium">Invitations</h3>
          <div v-for="invite in list.invitations" :key="invite.id" class="flex items-center gap-2">
            <div class="min-w-0 flex-1">
              <p>{{ invite.slug }} · {{ invite.role }}</p>
              <p class="text-xs text-muted">From {{ invite.from }}</p>
            </div>
            <UiButton label="Accept" size="sm" @click="change({ action: 'accept', invitationId: invite.id })" />
          </div>
        </section>
        <div v-if="list.organizations.length" class="flex items-center gap-2">
          <select v-model="slug" aria-label="Organization" data-slot="select-trigger" class="pointer-coarse:min-h-11" @change="creating = false; select('Skills')">
            <option v-for="org in list.organizations" :key="org.slug" :value="org.slug">{{ org.slug }} · {{ org.role }}</option>
          </select>
          <UiButton size="sm" variant="outline" icon="i-lucide-plus" label="New" @click="creating = !creating" />
        </div>
        <form v-if="creating" class="space-y-2" @submit.prevent="change({ action: 'create', slug: newSlug })">
          <label for="org-name" class="block font-medium">New organization</label>
          <div class="flex items-center gap-2">
            <UiInput class="min-w-0 flex-1" id="org-name" v-model="newSlug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxlength="63" placeholder="design-team" />
            <UiButton type="submit" label="Create" />
          </div>
          <p class="text-xs text-muted">Use lowercase letters, digits and single hyphens.</p>
        </form>
        <div v-if="organization" class="everyplace-segment max-w-full flex-wrap" role="group" aria-label="Organization settings">
          <button v-for="tab in tabs" :key="tab" class="px-3!" type="button" :aria-pressed="section === tab" @click="select(tab)">{{ tab }}</button>
        </div>
        <template v-if="section === 'Skills' && organization">
          <section v-if="preview" class="space-y-3">
            <UiButton variant="ghost" icon="i-lucide-arrow-left" size="sm" label="All organization skills" @click="preview = undefined" />
            <p class="font-mono font-medium">{{ preview.name }} · v{{ preview.version }}</p>
            <div v-for="[path, contents] in skillFiles(preview)" :key="path" class="space-y-1">
              <p class="font-mono text-xs">{{ path }}</p>
              <pre class="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">{{ contents }}</pre>
            </div>
            <p class="text-xs text-muted">This pins v{{ preview.version }}. Choose Computers to install it on a device.</p>
            <UiButton class="max-w-full truncate" :label="`Install in ${workspace.name}`" @click="install(preview)" />
          </section>
          <section v-else class="space-y-3">
            <p v-if="!skills.length && !pending && !error" class="text-muted">No skills yet. Owners and admins can publish from the CLI.</p>
            <div v-for="skill in skills" :key="skill.itemId" class="flex items-center gap-2">
              <p class="min-w-0 flex-1 font-mono text-[13px]">{{ skill.name }} · v{{ skill.version }}</p>
              <UiButton size="sm" variant="outline" label="Review files" @click="review(skill.itemId)" />
            </div>
          </section>
        </template>
        <OrganizationPeople v-else-if="section === 'People' && members && organization" :people="members" :slug="slug" :role="organization.role" @change="change" />
        <OrganizationTokens
          v-else-if="section === 'CLI' || (section === 'Agents' && members)" :key="section"
          :workspace-id="workspace.id" :slug="slug" :skills="skills" :cli-tokens="list.cliTokens"
          :agents="members?.tokens" :issued="issued" @change="change" @done="load(slug, section)"
        />
      </fieldset>
    </template>
    <template v-if="error" #footer><p role="alert" class="text-sm text-error">{{ error }}</p></template>
  </UiModal>
</template>
