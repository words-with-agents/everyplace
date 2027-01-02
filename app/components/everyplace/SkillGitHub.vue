<script setup lang="ts">
import type { Item } from "../Workspace.vue"
import type { githubSkill } from "../../../server/utils/github-skill"
import { signInTarget } from "../../../shared/workspace-routes"

const props = defineProps<{ item: Item; workspaceId: string; disabled: boolean }>()
const emit = defineEmits<{ pull: [body: string] }>()
const auth = useAuthClient()
const { data: session } = useNuxtData<{ providers: AuthProviders }>("everyplace-session")
const open = ref(false)
const pending = ref(false)
const error = ref("")
type Result = Awaited<ReturnType<typeof githubSkill>> | { state: "connect" }
const result = shallowRef<Result>()
const review = computed(() => result.value?.state === "review" ? result.value : undefined)

async function sync(mode?: "direct" | "pull-request") {
  if (props.item.bodyDeferred) return
  open.value = true
  pending.value = true
  error.value = ""
  const current = review.value
  if (!mode) result.value = undefined
  try {
    result.value = await $fetch<Result>(`/api/workspaces/${props.workspaceId}/items/${props.item.id}/github`, {
      method: "POST",
      body: { version: props.item.version, ...(mode && current && { push: { mode, branch: current.branch, sha: current.sha } }) },
    })
  } catch (cause) {
    const failure = cause as { status?: number; data?: { message?: string } }
    result.value = failure.status === 401 ? { state: "connect" } : undefined
    error.value = failure.data?.message || "Couldn't confirm the GitHub version. Check again."
  } finally {
    pending.value = false
  }
}

async function connect() {
  pending.value = true
  error.value = ""
  try {
    const url = new URL(location.href)
    const response = await auth.linkSocial({
      provider: "github", callbackURL: signInTarget(url), errorCallbackURL: signInTarget(url, true),
      scopes: review.value ? [review.value.private ? "repo" : "public_repo"] : [],
    })
    if (response.error) error.value = response.error.message || "Couldn't connect GitHub."
  } catch {
    error.value = "Couldn't connect GitHub."
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <UiButton v-if="session?.providers.github" icon="i-simple-icons-github" label="Sync with GitHub" size="sm"
    variant="outline" :disabled="disabled || pending || item.bodyDeferred" @click="sync()" />
  <LazyUiModal v-if="open" v-model:open="open" title="Sync with GitHub" :description="item.source">
    <template #body>
      <div class="space-y-3 text-sm wrap-anywhere">
        <p v-if="error" role="alert" class="text-error">{{ error }}</p>
        <p v-if="pending" role="status">{{ review ? "Contacting GitHub…" : "Checking GitHub…" }}</p>
        <p v-else-if="result?.state === 'connect'">Connect GitHub to compare your saved skill with its repository.</p>
        <a v-else-if="result?.state === 'pushed'" :href="result.url" target="_blank" rel="noopener" class="underline">View commit on GitHub ↗</a>
        <a v-else-if="result?.state === 'pull-request'" :href="result.url" target="_blank" rel="noopener" class="underline">View pull request on GitHub ↗</a>
        <template v-else-if="result?.state === 'branch-created'">
          <p>Saved to <code>{{ result.head }}</code>. Everyplace couldn't confirm the pull request.</p>
          <a :href="result.url" target="_blank" rel="noopener" class="underline">Continue on GitHub ↗</a>
        </template>
        <template v-else-if="review">
          <p class="font-mono">{{ review.repo }} · {{ review.branch }} · {{ review.path }}</p>
          <p v-if="item.bodyDeferred" role="status">Loading skill content…</p>
          <p v-else-if="review.body === item.body">GitHub matches v{{ item.version }}.</p>
          <template v-else>
            <div class="grid gap-3 sm:grid-cols-2">
              <div v-for="entry in [{ label: 'GitHub', body: review.body }, { label: 'Everyplace v' + item.version, body: item.body }]" :key="entry.label" class="min-w-0">
                <p class="mb-1 font-medium">{{ entry.label }}</p>
                <pre class="max-h-64 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap">{{ entry.body }}</pre>
              </div>
            </div>
            <p v-if="review.access === 'write'">A pull request puts your changes on a new branch in this {{ review.private ? 'private' : 'public' }} repository. A direct push updates <code>{{ review.branch }}</code> immediately.</p>
            <p v-else-if="review.access === 'authorize'">Publishing requires GitHub write access to {{ review.private ? 'public and private' : 'public' }} repositories.</p>
            <p v-else>You have read-only access. You can open the GitHub version as a draft.</p>
          </template>
        </template>
      </div>
    </template>
    <template #footer>
      <div class="flex w-full flex-wrap justify-end gap-2">
        <UiButton label="Close" variant="ghost" @click="open = false" />
        <UiButton v-if="!result" label="Compare again" :disabled="pending || disabled" @click="sync()" />
        <UiButton v-if="result?.state === 'connect'" label="Connect GitHub" :disabled="pending" @click="connect" />
        <template v-if="review && !item.bodyDeferred && review.body !== item.body">
          <UiButton label="Open GitHub draft" variant="outline" :disabled="pending || disabled" @click="open = false; emit('pull', review.body)" />
          <UiButton v-if="review.access === 'authorize'" label="Authorize GitHub" :disabled="pending" @click="connect" />
          <template v-if="review.access === 'write'">
            <UiButton label="Push directly" variant="outline" :disabled="pending || disabled" @click="sync('direct')" />
            <UiButton label="Open pull request" :disabled="pending || disabled" @click="sync('pull-request')" />
          </template>
        </template>
      </div>
    </template>
  </LazyUiModal>
</template>
