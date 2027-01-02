<script setup lang="ts">
import { problemText } from "~/utils/services"

/** Starts an account again without its passkeys. `back` says how the sign-in went that somebody just left for. */
const { email, providers, back } = defineProps<{ email: string; providers: { id: "github" | "google"; label: string }[]; back?: "back" | "failed" }>()
const emit = defineEmits<{ removed: [] }>()

const $auth = useAuthClient()
const toast = useToast()
const open = ref(back !== undefined)
const signedIn = ref(back === "back")
const busy = ref<string | null>(null)
const failure = ref(back === "failed" ? "That sign-in didn’t finish. Try again." : "")

async function signIn(provider: "github" | "google") {
  busy.value = provider
  failure.value = ""
  const { error } = await $auth.signIn.social({ provider, callbackURL: "/?account=lost-passkey", errorCallbackURL: "/?account=lost-passkey&auth_error=1" }).catch((cause: unknown) => ({ error: { message: problemText(cause) } }))
  // The page is about to leave, so the button stays busy unless it does not.
  if (!error) return
  busy.value = null
  failure.value = error.message || "Couldn’t start that sign-in."
}

async function remove() {
  busy.value = "remove"
  failure.value = ""
  try {
    const { unconfirmed, failed } = await $fetch<{ unconfirmed: string[]; failed: string[] }>("/api/passkeys", { method: "DELETE" })
    if (failed.length) failure.value = `Still connected: ${failed.join(", ")}. Your passkeys stay until this is done. Try again.`
    else {
      toast.add({
        title: "Passkeys removed. You can add a new one now.", icon: "i-lucide-check",
        ...(unconfirmed.length ? { description: `${unconfirmed.join(", ")} did not confirm that Everyplace is out. Remove Everyplace in your account there too.` } : {}),
      })
      emit("removed")
    }
  } catch (error) {
    if ((error as { data?: { data?: { signIn?: true } } }).data?.data?.signIn) signedIn.value = false
    failure.value = problemText(error)
  }
  busy.value = null
}
</script>

<template>
  <UiButton v-if="!open" variant="link" size="sm" class="p-0" label="Lost your passkey?" @click="open = true" />
  <section v-else aria-labelledby="lost-passkey" class="space-y-3 rounded-lg bg-muted p-4 text-sm">
    <h4 id="lost-passkey" class="font-medium text-highlighted">Start again without your passkeys</h4>
    <p>This removes every passkey of {{ email }}, disconnects all your online services and assistants, and signs you out everywhere else. Your profiles and paired computers stay.</p>
    <p v-if="!signedIn">Sign in again first, so we know it’s you.</p>
    <p v-if="failure" role="alert">{{ failure }}</p>
    <div class="flex flex-wrap gap-2">
      <UiButton v-if="signedIn" size="sm" color="error" label="Remove and disconnect everything" :loading="busy === 'remove'" @click="remove" />
      <template v-else>
        <UiButton v-for="provider in providers" :key="provider.id" size="sm" variant="outline" :label="`Sign in with ${provider.label}`" :loading="busy === provider.id" :disabled="busy !== null" @click="signIn(provider.id)" />
      </template>
      <UiButton size="sm" variant="ghost" label="Cancel" :disabled="busy !== null" @click="open = false" />
    </div>
  </section>
</template>
