<script setup lang="ts">
import type { OrganizationAction, OrganizationList, OrganizationMembers } from "../../../shared/organizations"
import type { SkillDetails, SkillLibrary, SkillRelease } from "../../../shared/skill-releases"
import { skillFiles } from "../../utils/skill-review"
import OrganizationPeople from "./OrganizationPeople.vue"
import OrganizationTokens from "./OrganizationTokens.vue"
import PageHeader from "./PageHeader.vue"

const props = defineProps<{
  workspace: { id: string; name: string }
  organization: OrganizationList["organizations"][number]
  section: string
}>()
const emit = defineEmits<{ installed: [itemId: string]; changed: []; cli: []; members: [] }>()
const { slug, role } = props.organization
const { run, pending: actionPending, error } = useSkillActions(props.workspace.id, "organizations")
const loading = ref(false)
const pending = computed(() => actionPending.value || (loading.value ? "load" : undefined))
const skills = shallowRef<SkillLibrary["skills"]>([])
const preview = shallowRef<SkillRelease>()
const members = shallowRef<OrganizationMembers>()
const issued = ref<string>()

async function load() {
  issued.value = undefined
  if (props.section === "Members") {
    members.value = await run<OrganizationMembers>({ action: "members", slug })
    return
  }
  if (props.section === "Skills") {
    const result = await run<SkillLibrary>({ action: "skills", slug, input: { action: "list" } })
    if (result) skills.value = result.skills
    return
  }
  if (pending.value) return
  loading.value = true
  error.value = ""
  try {
    const endpoint = `/api/workspaces/${props.workspace.id}/organizations`
    const [skillResult, memberResult] = await Promise.all([
      $fetch<SkillLibrary>(endpoint, { method: "POST", body: { action: "skills", slug, input: { action: "list" } } }),
      $fetch<OrganizationMembers>(endpoint, { method: "POST", body: { action: "members", slug } }),
    ])
    skills.value = skillResult.skills
    members.value = memberResult
  } catch (cause) {
    const message = (cause as { data?: { message?: string } }).data?.message
    error.value = message || "Couldn’t complete that request. Try again."
  } finally {
    loading.value = false
  }
}
onMounted(load)

async function change(action: OrganizationAction) {
  if (action.action === "agent-token") {
    issued.value = (await run<{ token: string }>(action))?.token
    return
  }
  if (!await run(action)) return
  if ((action.action === "remove" || action.action === "role") && action.memberId === members.value?.selfId)
    return emit("changed")
  await load()
}
async function review(itemId: string) {
  const result = await run<SkillDetails>({ action: "skills", slug, input: { action: "show", itemId } })
  preview.value = result?.release
}
async function install(release: SkillRelease) {
  const result = await run<{ itemId: string }>({ action: "install", slug, name: release.name, version: release.version })
  if (result) emit("installed", result.itemId)
}
</script>

<template>
  <div class="w-full space-y-6 text-sm wrap-anywhere">
    <PageHeader :title="section">
      <UiButton v-if="role !== 'member' && section !== 'Members'" icon="i-lucide-user-plus" variant="outline" label="Invite people" @click="emit('members')" />
      <UiButton variant="ghost" icon="i-lucide-terminal" label="CLI" @click="emit('cli')" />
    </PageHeader>
    <p class="font-medium text-muted">{{ slug }}</p>
    <p v-if="error" role="alert" class="text-error">{{ error }}</p>
    <fieldset :disabled="!!pending" class="min-w-0 space-y-5">
      <template v-if="section === 'Skills'">
        <div v-if="preview" class="space-y-3">
          <UiButton variant="ghost" icon="i-lucide-arrow-left" size="sm" label="All skills" @click="preview = undefined" />
          <p class="font-mono font-medium">{{ preview.name }} · v{{ preview.version }}</p>
          <div v-for="[path, contents] in skillFiles(preview)" :key="path" class="space-y-1">
            <p class="font-mono text-xs">{{ path }}</p>
            <pre class="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">{{ contents }}</pre>
          </div>
          <p class="text-muted">This pins v{{ preview.version }}. Choose Computers to install it on a device.</p>
          <UiButton class="max-w-full truncate" :label="`Install in ${workspace.name}`" @click="install(preview)" />
        </div>
        <div v-else-if="!skills.length && !pending && !error" class="space-y-2">
          <p class="text-muted">No shared skills yet. Owners and admins can publish from the CLI.</p>
          <code v-if="role !== 'member'" class="block rounded-md bg-muted p-3 text-xs select-all">everyplace skills import ./skills --org {{ slug }}</code>
        </div>
        <ul v-else class="divide-y divide-default">
          <li v-for="skill in skills" :key="skill.itemId" class="flex items-center gap-2 py-2">
            <p class="min-w-0 flex-1 font-mono text-sm">{{ skill.name }} · v{{ skill.version }}</p>
            <UiButton size="sm" variant="outline" label="Review files" @click="review(skill.itemId)" />
          </li>
        </ul>
      </template>
      <OrganizationPeople v-else-if="section === 'Members' && members" :people="members" :slug="slug" :role="role" @change="change" />
      <OrganizationTokens
        v-else-if="members" :slug="slug" :skills="skills" :agents="members.tokens"
        :issued="issued" @change="change" @done="load"
      />
      <p v-if="pending" role="status" class="text-muted">Loading…</p>
    </fieldset>
  </div>
</template>
