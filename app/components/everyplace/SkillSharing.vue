<script setup lang="ts">
import { parseThread } from "@everyplace/t3-threads/links"
import { sessionLink } from "whoacted"
import type { SkillAction, SkillDetails, SkillRole } from "../../../shared/skill-releases"
import { changedFiles, skillFiles } from "../../utils/skill-review"
import type { Item } from "../Workspace.vue"

const open = defineModel<boolean>("open", { required: true })
const props = defineProps<{ workspaceId: string; item: Item }>()
const emit = defineEmits<{ refresh: []; left: [] }>()
const notice = ref("")
const { run, pending, error } = useSkillActions(props.workspaceId)
defineExpose({ pending })
const detail = shallowRef<SkillDetails>()
const origin = useRequestURL().origin
const linkUrl = computed(() => detail.value?.link ? `${origin}/shared-skill#${detail.value.link.token}` : "")
const selected = computed(() => detail.value?.history.find(row => row.version === detail.value?.release.version))
const session = computed(() => {
  const thread = selected.value?.agent?.session?.thread
  const ref = thread && parseThread(thread)
  // whoacted encodes the two literal ids when building a hosted link.
  return sessionLink(ref && ref.environmentId ? `t3-thread://v2/${ref.environmentId}/${ref.threadId}` : thread)
})
const email = ref("")
const role = ref<SkillRole>("read")
const section = ref("")
const confirm = ref("")
const draft = ref("")
const editing = computed(() => draft.value !== detail.value?.release.body)
const canPublish = computed(() => detail.value?.role === "publish" || detail.value?.role === "owner")
const tabs = computed(() => [
  ...(props.item.shared ? [] : ["Access"]), "Versions", ...(detail.value?.proposals.length ? ["Proposals"] : []),
])
const itemId = props.item.id
async function show(version?: number) {
  // When this fails, the next render puts the version select back to the loaded one, so only its options are memoized.
  const response = await run<SkillDetails>({ action: "show", itemId, version })
  if (!response) return
  detail.value = response
  draft.value = response.release.body
  if (!tabs.value.includes(section.value)) section.value = "Versions"
}
watch(open, visible => {
  if (!visible) return
  detail.value = undefined
  notice.value = ""
  email.value = ""
  role.value = "read"
  section.value = props.item.shared ? "Versions" : "Access"
  confirm.value = ""
  show()
}, { immediate: true })
async function change(action: SkillAction, title: string) {
  if (!await run(action)) return
  notice.value = title
  email.value = ""
  confirm.value = ""
  emit("refresh")
  await show()
}
async function leave(invitationId: string) {
  if (!await run({ action: "decline", invitationId })) return
  open.value = false
  emit("left")
}
function choose(tab: string) {
  section.value = tab
  notice.value = ""
  confirm.value = ""
  if (tab !== "Versions" && detail.value?.release.version !== detail.value?.latest) show(detail.value?.latest)
}
function submit(body: string, action: "publish" | "propose") {
  if (!detail.value) return
  const { name, version, files } = detail.value.release
  change({ action, itemId, name, version, body, files }, action === "publish" ? "Published a new version" : "Submitted for review")
}
</script>

<template>
  <UiModal v-model:open="open" :title="item.name" :description="item.shared ? 'Choose a version for this profile.' : 'Share this skill without giving access to the rest of the profile.'">
    <template #body>
      <p v-if="!detail && pending" role="status" class="text-sm text-muted">Loading…</p>
      <fieldset v-if="detail" class="min-w-0 space-y-5 text-sm wrap-anywhere" :disabled="!!pending">
        <div v-if="tabs.length > 1" class="everyplace-segment max-w-full flex-wrap" role="group" aria-label="Skill sharing">
          <button v-for="tab in tabs" :key="tab" type="button" class="px-3!" :disabled="editing" :aria-pressed="section === tab" @click="choose(tab)">
            {{ tab }}<span v-if="tab === 'Proposals'"> · {{ detail.proposals.length }}</span>
          </button>
        </div>

        <template v-if="section === 'Access'">
          <form class="space-y-2" @submit.prevent="change({ action: 'share', itemId, email: email.trim(), role }, 'Invitation added')">
            <label for="invite-email" class="font-medium">Invite a teammate</label>
            <UiInput id="invite-email" v-model="email" type="email" required autocomplete="off" placeholder="name@company.com" class="w-full" />
            <div class="flex items-center gap-2">
              <select v-model="role" aria-label="Permission" data-slot="select-trigger" class="pointer-coarse:min-h-11">
                <option value="read">Can read</option>
                <option value="propose">Can propose changes</option>
                <option value="publish">Can publish</option>
              </select>
              <UiButton type="submit" label="Invite" :loading="pending === 'share'" />
            </div>
            <p class="text-xs text-muted">They can accept in Skills → Invitations and CLI using their verified email.</p>
          </form>
          <div v-if="detail.grants.length" v-memo="[detail, confirm]">
            <p class="font-medium">People with access</p>
            <div v-for="grant in detail.grants" :key="grant.id" class="flex flex-wrap items-center gap-2 py-2">
              <div class="min-w-32 flex-1">
                <p>{{ grant.email }}</p>
                <p class="text-xs text-muted">{{ grant.accepted ? "Accepted" : "Invited" }} · Can {{ grant.role }}</p>
              </div>
              <template v-if="confirm === grant.id">
                <UiButton size="sm" variant="ghost" label="Cancel" @click="confirm = ''" />
                <UiButton size="sm" color="error" label="Revoke access" @click="change({ action: 'revoke', itemId, grantId: grant.id }, 'Access revoked')" />
              </template>
              <UiButton v-else size="sm" variant="ghost" label="Revoke" @click="confirm = grant.id" />
            </div>
          </div>
          <section v-if="detail.link || detail.publicVersion !== detail.latest" class="space-y-2 border-t border-default pt-4">
            <h3 class="flex items-center gap-2 font-medium">
              <UiIcon name="i-lucide-link" />
              Share by link · v{{ detail.link?.version ?? detail.latest }}
            </h3>
            <p class="text-xs text-muted">Anyone with the link can read and download all files in this version without signing in. Later edits stay separate.</p>
            <template v-if="detail.link">
              <div v-if="confirm === 'revoke-link'" class="space-y-2">
                <p>Stop everyone from using this link?</p>
                <UiButton label="Cancel" variant="ghost" @click="confirm = ''" />
                <UiButton label="Revoke link" color="error" :loading="pending === 'revoke-link'" @click="change({ action: 'revoke-link', itemId, linkId: detail.link.id }, 'Link revoked')" />
              </div>
              <div v-else class="flex flex-wrap items-center gap-2">
                <a :href="linkUrl" class="min-w-32 flex-1 truncate text-sm underline underline-offset-2" target="_blank" rel="noreferrer">{{ linkUrl }}</a>
                <UiCopyButton :value="linkUrl" label="Copy link" variant="outline" />
                <UiButton label="Revoke" size="sm" variant="ghost" @click="confirm = 'revoke-link'" />
              </div>
            </template>
            <UiButton v-else label="Create link" variant="outline" :loading="pending === 'create-link'" @click="change({ action: 'create-link', itemId, version: detail.latest }, 'Link created')" />
          </section>
          <section class="space-y-2 border-t border-default pt-4">
            <p class="flex items-center gap-2 font-medium">
              <UiIcon :name="detail.public ? 'i-lucide-globe' : 'i-lucide-lock'" />
              {{ detail.public ? `Public · v${detail.publicVersion}` : "Not listed in the public index" }}
            </p>
            <p class="text-xs text-muted">Anyone can find and download a public version without a link.</p>
            <div v-if="confirm === 'public'" class="space-y-2">
              <p>List these files in the public skill index?</p>
              <ul class="font-mono text-xs"><li v-for="[path] in skillFiles(detail.release)" :key="path">{{ path }}</li></ul>
              <UiButton label="Cancel" variant="ghost" @click="confirm = ''" />
              <UiButton label="Confirm public listing" @click="change({ action: 'visibility', itemId, public: true, version: detail.latest }, 'Listed in the public index')" />
            </div>
            <div v-else class="flex flex-wrap gap-2">
              <UiButton v-if="detail.publicVersion !== detail.latest" variant="outline" :label="`Make v${detail.latest} public`" @click="confirm = 'public'" />
              <UiButton v-if="detail.public" variant="outline" label="Remove public listing" @click="change({ action: 'visibility', itemId, public: false, version: detail.latest }, 'Removed from the public index')" />
            </div>
          </section>
        </template>

        <template v-else-if="section === 'Versions'">
          <div class="space-y-2">
            <p v-if="detail.from">Shared by {{ detail.from }}</p>
            <p v-if="item.shared" class="text-muted">
              {{ detail.following ? "Following updates" : `Pinned to v${detail.version}` }} · Can {{ detail.role }}
            </p>
            <label for="release-version" class="block font-medium">Version history</label>
            <select id="release-version" :disabled="editing" :value="detail.release.version" data-slot="select-trigger" class="pointer-coarse:min-h-11" @change="show(Number(($event.target as HTMLSelectElement).value))">
              <option v-if="!detail.history.length" :value="detail.version">v{{ detail.version }} · Current</option>
              <option v-for="v in detail.history" :key="v.version" v-memo="[v, v.version === detail.latest]" :value="v.version">
                v{{ v.version }} · {{ new Date(v.createdAt).toLocaleDateString() }}{{ v.publisher ? " · " + (v.byline ?? v.publisher) : "" }}{{ v.version === detail.latest ? " · Latest" : "" }}
              </option>
            </select>
            <p v-if="selected?.agent" class="flex flex-wrap gap-x-2 text-sm text-muted">
              <span class="break-words">{{ selected.byline }}</span>
              <span v-if="selected.agent.model">{{ selected.agent.model }}</span>
              <time class="tabular-nums" :datetime="new Date(selected.createdAt).toISOString()">{{ new Date(selected.createdAt).toLocaleTimeString() }}</time>
              <a v-if="session" :href="session" target="_blank" rel="noreferrer" class="underline underline-offset-2">Open T3 Code session</a>
            </p>
            <p v-if="detail.release.digest" class="font-mono text-xs text-muted">{{ detail.release.digest }}</p>
          </div>
          <div v-memo="[detail.release]" class="divide-y divide-[var(--ui-border)]">
            <details v-for="[path, contents] in skillFiles(detail.release)" :key="path">
              <summary class="cursor-pointer py-3 font-mono text-sm">{{ path }}</summary>
              <pre class="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">{{ contents }}</pre>
            </details>
          </div>
          <div v-if="item.shared && !editing" class="flex flex-wrap gap-2">
            <UiButton
              v-if="detail.following || detail.release.version !== detail.version" :label="`Pin v${detail.release.version}`"
              @click="change({ action: 'update', itemId, version: detail.release.version, following: false }, 'Version pinned')"
            />
            <UiButton
              v-if="!detail.organizationInstall && !detail.following && detail.release.version === detail.latest" variant="outline" label="Follow future updates"
              @click="change({ action: 'update', itemId, version: detail.latest, following: true }, 'Following updates')"
            />
          </div>
          <section v-if="item.shared && detail.role !== 'read' && detail.release.version === detail.latest" class="space-y-2">
            <label class="font-medium" for="shared-edit">Edit SKILL.md</label>
            <UiTextarea id="shared-edit" v-model="draft" rows="8" class="font-mono" />
            <div class="flex flex-wrap gap-2">
              <UiButton v-if="editing" variant="ghost" label="Discard" @click="draft = detail.release.body" />
              <UiButton label="Propose changes" :disabled="!editing" @click="submit(draft, 'propose')" />
              <UiButton v-if="canPublish" variant="outline" label="Publish to team" :disabled="!editing" @click="submit(draft, 'publish')" />
            </div>
          </section>
          <section v-if="detail.grantId && !editing" class="space-y-2 border-t border-default pt-4">
            <template v-if="confirm === 'leave'">
              <p>This removes the skill from your profile and synced computers. {{ item.source.startsWith('org:') ? 'Switch to the organization to install it again.' : 'You’ll need another invitation to get it back.' }}</p>
              <UiButton label="Cancel" variant="ghost" @click="confirm = ''" />
              <UiButton label="Confirm leaving" color="error" @click="leave(detail.grantId)" />
            </template>
            <UiButton v-else label="Leave shared skill" variant="ghost" @click="confirm = 'leave'" />
          </section>
          <template v-if="!item.shared && detail.release.version !== detail.latest">
            <p class="text-xs text-muted">Restore these files as a new version for everyone following this skill.</p>
            <UiButton :label="`Restore v${detail.release.version} as new version`" @click="change({ action: 'rollback', itemId, version: detail.latest, restore: detail.release.version }, 'Version restored')" />
          </template>
        </template>

        <template v-else>
          <section v-for="proposal in detail.proposals" :key="proposal.id" class="space-y-3">
            <p class="font-medium">{{ proposal.byline }} · Based on v{{ proposal.version }}</p>
            <p v-if="proposal.version !== detail.latest" class="text-warning">A newer version exists. Ask for a new proposal.</p>
            <div v-for="file in changedFiles(detail.release, proposal)" :key="file.path" class="space-y-1">
              <p class="font-mono text-xs">{{ file.path }}</p>
              <pre v-if="file.before !== undefined" class="max-h-48 overflow-auto rounded-md bg-muted text-error p-2 text-xs whitespace-pre-wrap"><span class="text-error">− </span>{{ file.before }}</pre>
              <pre v-if="file.after !== undefined" class="max-h-48 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap"><span class="text-success">+ </span>{{ file.after }}</pre>
            </div>
            <div v-if="canPublish" class="flex flex-wrap gap-2">
              <UiButton label="Approve and publish" :disabled="proposal.version !== detail.latest" @click="change({ action: 'review', itemId, proposalId: proposal.id, approve: true }, 'Proposal published')" />
              <UiButton variant="outline" label="Reject" @click="change({ action: 'review', itemId, proposalId: proposal.id, approve: false }, 'Proposal rejected')" />
            </div>
          </section>
        </template>
      </fieldset>
    </template>
    <template v-if="notice || error" #footer>
      <p v-if="error" class="text-sm text-error" role="alert">{{ error }}</p>
      <p v-else class="flex items-center gap-2 text-sm text-success" role="status"><UiIcon name="i-lucide-check" />{{ notice }}</p>
    </template>
  </UiModal>
</template>
