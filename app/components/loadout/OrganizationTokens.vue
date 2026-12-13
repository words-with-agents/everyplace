<script setup lang="ts">
import type { OrganizationAction, OrganizationList, OrganizationMembers } from "../../../shared/organizations"
import type { SkillSummary } from "../../../shared/skill-releases"
import { cliPrefix } from "../../utils/action-prompt"

const props = defineProps<{
  workspaceId: string
  slug: string
  skills: SkillSummary[]
  cliTokens: OrganizationList["cliTokens"]
  agents?: OrganizationMembers["tokens"]
  issued?: string
}>()
const emit = defineEmits<{ change: [action: OrganizationAction]; done: [] }>()
const origin = useRequestURL().origin
const name = ref("")
const itemIds = ref<string[]>([])
const revoking = ref("")
const tokens = computed(() => props.agents
  ? props.agents.map(t => ({ id: t.id, name: t.name, scope: t.itemIds.map(id => props.skills.find(s => s.itemId === id)?.name ?? id).join(", ") }))
  : props.cliTokens.map(t => ({ id: t.id, name: "CLI · " + t.id.slice(-8), scope: new Date(t.createdAt).toLocaleDateString() })),
)
</script>

<template>
  <div v-if="issued" class="space-y-2">
    <label for="org-token">Save this token now. You won’t see it again.</label>
    <UiInput id="org-token" :model-value="issued" readonly class="w-full font-mono" @focus="($event.target as HTMLInputElement).select()" />
    <template v-if="agents">
      <p class="text-xs text-muted">Use the token as a Bearer token to read these releases.</p>
      <code v-for="s in skills.filter(s => itemIds.includes(s.itemId))" :key="s.itemId" class="block rounded-md bg-muted p-3 text-xs select-all">{{ origin }}/api/skills/{{ s.itemId }}/releases/{{ s.version }}</code>
    </template>
    <template v-else>
      <p>Set <code>EVERYPLACE_ORG_TOKEN</code> to this token and <code>EVERYPLACE_WORKSPACE</code> to <code>{{ workspaceId }}</code> in your shell.</p>
      <code class="block rounded-md bg-muted p-3 text-xs select-all">{{ cliPrefix(origin) }} org list --workspace {{ workspaceId }} --server {{ origin }}</code>
    </template>
    <UiButton label="Done" @click="emit('done')" />
  </div>
  <form v-else-if="agents" class="space-y-3" @submit.prevent="emit('change', { action: 'agent-token', slug, name, itemIds })">
    <label for="org-agent" class="block font-medium">Read-only agent</label>
    <UiInput id="org-agent" v-model="name" class="w-full" required maxlength="80" placeholder="Agent name" />
    <p class="text-xs text-muted">{{ skills.length ? "This token can read releases only for the skills you select." : "Publish a skill before creating an agent token." }}</p>
    <div>
      <label v-for="s in skills" :key="s.itemId" class="flex min-h-8 cursor-pointer items-center gap-2 font-mono text-[13px] pointer-coarse:min-h-11">
        <input v-model="itemIds" type="checkbox" class="accent-inverted" :value="s.itemId" :disabled="itemIds.length >= 100 && !itemIds.includes(s.itemId)" />
        {{ s.name }}
      </label>
    </div>
    <UiButton type="submit" :disabled="!itemIds.length || !name.trim()" label="Create read-only token" />
  </form>
  <section v-else class="space-y-2">
    <h3 class="font-medium">Organization CLI token</h3>
    <p class="text-muted">This token has your permissions in all your organizations. It can install skills in this workspace. Keep it private.</p>
    <UiButton label="Create CLI token" @click="emit('change', { action: 'cli-token' })" />
    <p v-if="slug" class="text-xs text-muted">With the CLI configured, run <code>everyplace skills list --org {{ slug }}</code>.</p>
  </section>
  <section v-if="tokens.length && !issued" class="space-y-2 border-t border-default pt-4">
    <h3 class="font-medium">Active tokens</h3>
    <div v-for="token in tokens" :key="token.id" class="flex flex-wrap items-center gap-2">
      <div class="min-w-32 flex-1">
        <p>{{ token.name }}</p>
        <p class="text-xs text-muted">{{ token.scope }}</p>
      </div>
      <template v-if="revoking === token.id">
        <UiButton size="sm" label="Cancel" variant="ghost" @click="revoking = ''" />
        <UiButton size="sm" color="error" label="Revoke token" @click="emit('change', agents ? { action: 'revoke-agent', tokenId: token.id, slug } : { action: 'revoke-cli', tokenId: token.id })" />
      </template>
      <UiButton v-else size="sm" label="Revoke" variant="ghost" @click="revoking = token.id" />
    </div>
  </section>
</template>
