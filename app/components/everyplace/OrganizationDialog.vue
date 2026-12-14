<script setup lang="ts">
import type { OrganizationAction, OrganizationList } from "../../../shared/organizations"
import CopyPrompt from "./CopyPrompt.vue"
import OrganizationTokens from "./OrganizationTokens.vue"

const props = defineProps<{
  workspace: { id: string; name: string }
  dialog: "create" | "cli" | OrganizationList["invitations"][number]
}>()
const emit = defineEmits<{ close: []; joined: [slug: string, created: boolean] }>()
const { run, pending, error } = useSkillActions(props.workspace.id, "organizations")
const name = ref("")
const issued = ref<string>()
const tokens = shallowRef<OrganizationList["cliTokens"]>()
const invitation = computed(() => typeof props.dialog === "object" ? props.dialog : undefined)

async function join() {
  const invite = invitation.value
  const slug = invite?.slug ?? name.value.trim().toLowerCase()
  if (await run(invite ? { action: "accept", invitationId: invite.id } : { action: "create", slug }))
    emit("joined", slug, !invite)
}

async function load() {
  issued.value = undefined
  tokens.value = (await run<OrganizationList>({ action: "list" }))?.cliTokens
}
onMounted(() => { if (props.dialog === "cli") load() })
async function change(action: OrganizationAction) {
  if (action.action === "cli-token") issued.value = (await run<{ token: string }>(action))?.token
  else if (await run(action)) await load()
}
</script>

<template>
  <UiModal
    :open="true" :title="invitation ? 'Join ' + invitation.slug : dialog === 'cli' ? 'Organization CLI' : 'New organization'"
    :description="dialog === 'cli' ? 'Manage access from your terminal.' : 'Share skills with teammates. Your computers, connections and usage stay private.'"
    :busy="!!pending" @update:open="!pending && emit('close')"
  >
    <template #body>
      <fieldset :disabled="!!pending" class="min-w-0 space-y-4 text-sm wrap-anywhere">
        <template v-if="dialog === 'cli'">
          <OrganizationTokens
            v-if="tokens" :workspace-name="workspace.name" slug="" :skills="[]" :cli-tokens="tokens"
            :issued="issued" @change="change" @done="load"
          />
          <p v-else-if="pending" role="status">Loading…</p>
        </template>
        <form v-else class="space-y-4" @submit.prevent="join">
          <p v-if="invitation">{{ invitation.from }} invited you to join {{ invitation.slug }} as {{ invitation.role }}.</p>
          <div v-else class="space-y-2">
            <label for="org-name" class="block font-medium">Organization name</label>
            <UiInput id="org-name" v-model="name" class="w-full" autofocus required pattern="[A-Za-z0-9]+(-[A-Za-z0-9]+)*" maxlength="63" placeholder="design-team" />
            <p class="text-xs text-muted">Use letters, numbers and single hyphens. Names are saved in lowercase.</p>
          </div>
          <div class="flex flex-wrap items-center justify-end gap-2">
            <div v-if="!invitation" class="mr-auto"><CopyPrompt action="create-organization" /></div>
            <UiButton variant="ghost" label="Cancel" @click="emit('close')" />
            <UiButton type="submit" :loading="!!pending" :label="invitation ? 'Accept invitation' : 'Create organization'" />
          </div>
        </form>
        <p v-if="error" role="alert" class="text-error">{{ error }}</p>
      </fieldset>
    </template>
  </UiModal>
</template>
