<script setup lang="ts">
const { user } = defineProps<{ user: SessionUser }>()
const auth = useAuthClient()
const { data: session } = useEveryplaceSession()
const toast = useToast()
const name = ref(user.name)
const image = ref(user.image ?? null)
const { choose, busy, error } = useImageUpload(value => { image.value = value })
const saving = ref(false)
const changed = computed(() => name.value.trim() !== user.name || image.value !== (user.image ?? null))

async function save() {
  if (busy.value || saving.value || !name.value.trim() || !changed.value) return
  const userId = user.id
  const fields = { name: name.value.trim(), image: image.value }
  saving.value = true
  error.value = ""
  try {
    const result = await auth.updateUser(fields)
    if (result.error) {
      error.value = result.error.message || "Couldn't update your account."
      return
    }
    const current = session.value
    if (!current?.user || current.user.id !== userId) return
    session.value = { ...current, user: { ...current.user, ...fields } }
    name.value = fields.name
    toast.add({ title: "Account updated" })
  } catch {
    error.value = "Couldn't save your account. Try again."
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <form class="flex max-w-lg flex-col gap-6 text-sm" @submit.prevent="save">
    <div class="flex flex-wrap items-center gap-3">
      <UiAvatar :src="image ?? undefined" :alt="name" size="lg" class="size-16! ring-1 ring-default" />
      <UiButton variant="outline" :label="image ? 'Change photo' : 'Upload photo'" :disabled="saving" :loading="busy" @click="choose()" />
      <UiButton v-if="image" variant="ghost" label="Remove photo" :disabled="saving || busy" @click="image = null" />
    </div>
    <div class="flex flex-col gap-2">
      <label for="profile-name" class="font-medium">Display name</label>
      <UiInput id="profile-name" v-model="name" autocomplete="name" maxlength="80" required :disabled="saving" />
    </div>
    <div class="flex flex-col gap-1">
      <span class="font-medium">Email</span>
      <span class="wrap-anywhere text-muted">{{ user.email }}</span>
    </div>
    <p v-if="error" role="alert" class="text-error">{{ error }}</p>
    <UiButton class="self-start" type="submit" label="Save changes" :loading="saving" :disabled="!changed || busy || !name.trim()" />
  </form>
</template>
