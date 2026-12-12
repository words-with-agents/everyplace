<script setup lang="ts">
const { providers } = defineProps<{ providers?: AuthProviders | null }>()
const emit = defineEmits<{ signedIn: [] }>()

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
  run(provider, () => $auth.signIn.social({ provider, callbackURL: url.pathname === "/oauth" ? "/oauth" + url.search : "/", errorCallbackURL: "/?auth_error=1" }), `Couldn't start ${provider === "github" ? "GitHub" : "Google"} sign-in.`)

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
      <div class="mb-8 flex items-center justify-center gap-2 font-semibold tracking-tight text-highlighted">
        <span class="grid size-7 place-items-center rounded-lg bg-inverted text-inverted">
          <UIcon name="i-lucide-layers" class="size-4" />
        </span>
        Loadout
      </div>

      <div class="rounded-xl border border-default bg-default p-6">
        <template v-if="mode === 'signin'">
          <h1 class="text-lg font-semibold tracking-tight text-highlighted">Sign in to Loadout</h1>
          <p class="mt-1.5 text-sm leading-relaxed text-pretty text-muted">
            Use your skills and connections in web chats and on your computers. <a href="/docs" class="underline">How it works</a>
          </p>

          <div class="mt-6 space-y-2">
            <UButton
              v-for="provider in social"
              :key="provider.id"
              block
              size="lg"
              color="neutral"
              variant="outline"
              class="rounded-full"
              :icon="provider.icon"
              :disabled="!provider.on || (pending !== null && pending !== provider.id)"
              :loading="pending === provider.id"
              @click="withProvider(provider.id)"
            >
              {{ provider.label }}
              <template v-if="!provider.on" #trailing>
                <UBadge size="sm" color="neutral" variant="subtle" class="ms-auto rounded-full">Not set up</UBadge>
              </template>
            </UButton>
          </div>

          <USeparator class="my-5" label="or" :ui="{ label: 'text-xs text-dimmed' }" />

          <UButton
            block
            size="lg"
            color="neutral"
            class="rounded-full"
            icon="i-lucide-fingerprint"
            label="Sign in with a passkey"
            :disabled="!webauthn || (pending !== null && pending !== 'passkey')"
            :loading="pending === 'passkey'"
            @click="withPasskey"
          />
          <p v-if="mounted && !webauthn" class="mt-2 text-center text-xs text-muted">
            This browser can't use passkeys. Open Loadout in Chrome, Safari, Firefox or Edge.
          </p>
        </template>

        <form v-else class="space-y-4" @submit.prevent="signUp">
          <div>
            <h1 class="text-lg font-semibold tracking-tight text-highlighted">Create your account</h1>
            <p class="mt-1.5 text-sm leading-relaxed text-pretty text-muted">
              Your device saves a passkey, so there's no password to remember. Add GitHub or Google later from Account.
            </p>
          </div>
          <UFormField label="Name">
            <UInput v-model="name" class="w-full" autocomplete="name" placeholder="Ada Lovelace" required />
          </UFormField>
          <UFormField label="Email">
            <UInput v-model="email" class="w-full" type="email" autocomplete="email" placeholder="ada@example.com" required />
          </UFormField>
          <UButton
            block
            size="lg"
            type="submit"
            color="neutral"
            class="rounded-full"
            icon="i-lucide-fingerprint"
            label="Create a passkey"
            :disabled="!webauthn || !canSignUp"
            :loading="pending === 'signup'"
          />
        </form>

        <p v-if="error" role="alert" class="mt-4 flex gap-2 text-sm text-error">
          <UIcon name="i-lucide-circle-alert" class="mt-0.5 size-4 shrink-0" />{{ error }}
        </p>
      </div>

      <p class="mt-5 text-center text-sm text-muted">
        <template v-if="mode === 'signup'">
          Have an account?
          <button type="button" class="font-medium text-highlighted underline-offset-4 hover:underline" @click="mode = 'signin'; error = ''">
            Sign in
          </button>
        </template>
        <template v-else-if="providers?.passkeySignup">
          New to Loadout?
          <button type="button" class="font-medium text-highlighted underline-offset-4 hover:underline" @click="mode = 'signup'; error = ''">
            Create an account with a passkey
          </button>
        </template>
        <template v-else-if="providers">Loadout is invite only. Sign in with the GitHub or Google account you were invited with.</template>
      </p>
    </div>
  </main>
</template>
