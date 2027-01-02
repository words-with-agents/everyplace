<script setup lang="ts">
import type { OrganizationAction, OrganizationMembers, OrganizationRole } from "../../../shared/organizations"
import { memberPermissions } from "../../utils/organization-skills"

const props = defineProps<{ slug: string; role: OrganizationRole; people: OrganizationMembers }>()
const emit = defineEmits<{ change: [action: OrganizationAction] }>()
const email = ref("")
const inviteRole = ref<OrganizationRole>("member")
watch(() => props.people.invitations, () => {
  email.value = ""
  inviteRole.value = "member"
})
const roles = ["member", "admin", "owner"] as const
const editing = ref("")
const nextRole = ref<OrganizationRole>("member")
const removing = ref("")
const members = computed(() => props.people.members.map(m => ({ ...m, ...memberPermissions(props.role, props.people, m) })))
</script>

<template>
  <form v-if="role !== 'member'" class="space-y-2" @submit.prevent="emit('change', { action: 'invite', slug, email: email.trim(), role: inviteRole })">
    <label for="org-email" class="block font-medium">Invite a teammate</label>
    <div class="flex flex-wrap gap-2">
      <UiInput id="org-email" v-model="email" class="min-w-48 flex-1" type="email" required placeholder="name@company.com" />
      <select v-if="role === 'owner'" v-model="inviteRole" aria-label="Invitation role" class="w-auto! pointer-coarse:min-h-11" data-slot="select-trigger">
        <option v-for="r in roles" :key="r" :value="r">{{ r }}</option>
      </select>
      <UiButton label="Invite" type="submit" />
    </div>
    <p class="text-xs text-muted">Invitations appear in Everyplace. Ask them to sign in with this verified email and open the sidebar switcher.</p>
  </form>
  <section v-if="people.invitations.length" v-memo="[people.invitations, role, slug]" class="space-y-2">
    <h3 class="font-medium">Pending invitations</h3>
    <div v-for="invite in people.invitations" :key="invite.id" class="flex items-center gap-2">
      <p class="min-w-0 flex-1">{{ invite.email }} · {{ invite.role }}</p>
      <UiButton v-if="role === 'owner' || invite.role === 'member'" variant="ghost" size="sm" label="Cancel invitation" @click="emit('change', { action: 'cancel', slug, invitationId: invite.id })" />
    </div>
  </section>
  <section v-memo="[members, editing, nextRole, removing, slug]" class="space-y-3">
    <h3 class="font-medium">Current members</h3>
    <p class="text-xs text-muted">Members can propose edits. Admins can publish skills and manage members and agents. Owners can also change roles.</p>
    <div v-for="m in members" :key="m.id" class="flex flex-wrap items-center gap-2">
      <div class="min-w-32 flex-1">
        <p>{{ m.email }}{{ m.self ? " (you)" : "" }}</p>
        <p class="text-xs text-muted">{{ m.role }}</p>
      </div>
      <template v-if="editing === m.id">
        <select v-model="nextRole" :aria-label="`Role for ${m.email}`" class="w-auto! pointer-coarse:min-h-11" data-slot="select-trigger">
          <option v-for="r in roles" :key="r" :value="r">{{ r }}</option>
        </select>
        <UiButton variant="ghost" size="sm" label="Cancel" @click="editing = ''" />
        <UiButton size="sm" label="Save role" :disabled="nextRole === m.role" @click="emit('change', { action: 'role', slug, memberId: m.id, role: nextRole })" />
      </template>
      <template v-else-if="removing === m.id">
        <p class="w-full text-xs text-muted">Access to this organization’s skills will end.</p>
        <UiButton size="sm" variant="ghost" label="Cancel" @click="removing = ''" />
        <UiButton size="sm" color="error" :label="m.self ? 'Confirm leaving' : 'Confirm removal'" @click="emit('change', { action: 'remove', slug, memberId: m.id })" />
      </template>
      <div v-else-if="m.canChange || m.canRemove" class="flex items-center gap-2">
        <UiButton v-if="m.canChange" variant="outline" size="sm" label="Change role" @click="editing = m.id; nextRole = m.role; removing = ''" />
        <UiButton v-if="m.canRemove" variant="ghost" size="sm" :label="m.self ? 'Leave' : 'Remove'" @click="removing = m.id; editing = ''" />
      </div>
    </div>
  </section>
</template>
