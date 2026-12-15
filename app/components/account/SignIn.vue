<script setup lang="ts">
import { HOSTED_ORIGIN, LEGACY_HOSTED_ORIGIN } from "../../../shared/origin"
import { signInTarget } from "../../../shared/workspace-routes"

const { providers } = defineProps<{ providers?: AuthProviders | null }>()
const emit = defineEmits<{ signedIn: []; passkeyIntent: [] }>()

const $auth = useAuthClient()
const url = useRequestURL()

type Pending = "github" | "google" | "passkey" | "signup"
const pending = ref<Pending | null>(null)
const error = ref(url.searchParams.has("auth_error") ? "That sign-in didn't finish. Try again." : "")
const mode = ref<"signin" | "signup">("signin")
const name = ref("")
const email = ref("")

// Passkeys need WebAuthn, which every current browser has; an embedded or very old one may not.
const mounted = useMounted()
const webauthn = computed(() => mounted.value && "PublicKeyCredential" in window)

const social = computed(() => [
  { id: "github" as const, label: "Continue with GitHub", icon: "i-simple-icons-github", on: Boolean(providers?.github) },
  { id: "google" as const, label: "Continue with Google", icon: "i-simple-icons-google", on: Boolean(providers?.google) },
])

async function run(kind: Pending, action: () => Promise<{ error?: { code?: string; message?: string } | null } | undefined>, fallback: string) {
  pending.value = kind
  error.value = ""
  try {
    const result = await action()
    const failure = authErrorText(result?.error, fallback)
    if (failure) error.value = failure
    else if (!result?.error && kind !== "github" && kind !== "google") emit("signedIn")
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : fallback
  } finally {
    // An OAuth sign-in leaves the page; keep its button busy until it does.
    if (kind === "passkey" || kind === "signup" || error.value) pending.value = null
  }
}

const withProvider = (provider: "github" | "google") =>
  run(provider, () => $auth.signIn.social({ provider, callbackURL: signInTarget(url), errorCallbackURL: signInTarget(url, true) }), `Couldn't start ${provider === "github" ? "GitHub" : "Google"} sign-in.`)

const withPasskey = () => run("passkey", () => $auth.signIn.passkey(), "That passkey didn't work. Try another one.")

const canSignUp = computed(() => name.value.trim().length > 0 && /^\S+@\S+\.\S+$/.test(email.value.trim()))
const signUp = () =>
  run(
    "signup",
    () =>
      $auth.passkey.addPasskey({
        name: passkeyDeviceName(),
        context: JSON.stringify({ name: name.value.trim(), email: email.value.trim() }),
        createSession: true,
      }),
    "Couldn't create your passkey.",
  )
</script>

<template>
  <main class="grid min-h-dvh place-items-center bg-default px-4 py-12">
    <div class="w-full max-w-sm">
      <span aria-hidden="true" class="everyplace-mark mx-auto block size-8" />
      <h1 class="mt-4 mb-6 text-center text-2xl font-semibold tracking-tight text-highlighted">
        {{ mode === "signin" ? "Sign in to Everyplace" : "Create your account" }}
      </h1>

      <div v-if="mode === 'signin'" class="space-y-3">
        <UiButton
          v-for="provider in social"
          :key="provider.id"
          block
          size="lg"
          variant="outline"
          class="rounded-full"
          :icon="provider.icon"
          :disabled="!provider.on || (pending !== null && pending !== provider.id)"
          :loading="pending === provider.id"
          @click="withProvider(provider.id)"
        >
          {{ provider.label }}
          <UiBadge v-if="!provider.on" size="sm" variant="subtle" class="rounded-full">Not set up</UiBadge>
        </UiButton>
        <UiButton
          block
          size="lg"
          class="rounded-full"
          icon="i-lucide-fingerprint"
          label="Sign in with a passkey"
          :disabled="!webauthn || (pending !== null && pending !== 'passkey')"
          :loading="pending === 'passkey'"
          @pointerenter="emit('passkeyIntent')"
          @focus="emit('passkeyIntent')"
          @click="withPasskey"
        />
        <p v-if="mounted && !webauthn" class="mt-2 text-center text-xs text-muted">
          This browser can't use passkeys. Open Everyplace in Chrome, Safari, Firefox or Edge.
        </p>
        <p v-if="url.origin === HOSTED_ORIGIN" class="mt-2 text-center text-xs text-muted">
          Created your passkey before the move to everyplace.dev? <a :href="LEGACY_HOSTED_ORIGIN" class="underline">Sign in on the original domain.</a>
        </p>
      </div>

      <form v-else class="space-y-4" @focusin="emit('passkeyIntent')" @submit.prevent="signUp">
        <UiFormField label="Name">
          <UiInput v-model="name" class="w-full" autocomplete="name" placeholder="Ada Lovelace" required />
        </UiFormField>
        <UiFormField label="Email">
          <UiInput v-model="email" class="w-full" type="email" autocomplete="email" placeholder="ada@example.com" required />
        </UiFormField>
        <UiButton
          block
          size="lg"
          type="submit"
          class="rounded-full"
          icon="i-lucide-fingerprint"
          label="Create a passkey"
          :disabled="!webauthn || !canSignUp"
          :loading="pending === 'signup'"
        />
      </form>

      <p v-if="error" role="alert" class="mt-4 flex gap-2 text-sm text-error">
        <UiIcon name="i-lucide-circle-alert" class="mt-0.5 shrink-0" />{{ error }}
      </p>

      <p class="mt-6 text-center text-sm text-pretty text-muted">
        <template v-if="mode === 'signup'">
          Have an account?
          <button type="button" class="font-medium text-highlighted underline-offset-4 hover:underline" @click="mode = 'signin'; error = ''">
            Sign in
          </button>
        </template>
        <template v-else-if="providers?.passkeySignup">
          <button type="button" class="font-medium text-highlighted underline-offset-4 hover:underline" @click="mode = 'signup'; error = ''">
            Create an account with a passkey
          </button>
        </template>
        <template v-else-if="providers">Sign in with the GitHub or Google account that received your invitation.</template>
      </p>
      <nav aria-label="Help and policies" class="mt-4 flex flex-wrap justify-center gap-x-4 gap-y-2 text-sm text-muted underline underline-offset-4">
        <a href="/docs">Setup guide</a>
        <a href="/privacy">Privacy policy</a>
        <a href="/terms">Terms of service</a>
      </nav>
    </div>
  </main>
</template>
