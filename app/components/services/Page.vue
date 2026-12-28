<script setup lang="ts">
// The pages for the online services of one person. Links from an assistant open them, so each has its own address.
const { email } = defineProps<{ email: string }>()
const query = useRequestURL().searchParams
const service = query.get("service")
const tool = query.get("tool")
const approval = query.get("approval")
const address = query.get("connect")

useHead({ title: "Online services · Everyplace" })
if (import.meta.server) {
  // Another site must not show these buttons, nor learn which service the person was looking at.
  useResponseHeader("x-frame-options").value = "DENY"
  useResponseHeader("referrer-policy").value = "no-referrer"
}
</script>

<template>
  <main class="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-4 px-5 py-8 text-sm leading-relaxed wrap-anywhere">
    <ServicesApproval v-if="approval" :id="approval" />
    <ServicesTool v-else-if="service && tool" :service="service" :name="tool" />
    <ServicesDetails v-else-if="service" :id="service" />
    <ServicesConnect v-else-if="address !== null" :address="address" :problem="query.get('problem')" />
    <ServicesList v-else />
    <footer class="mt-4 flex flex-wrap justify-between gap-x-4 border-t border-default pt-4 text-muted">
      <span>Signed in as {{ email }}</span>
      <a v-if="query.size" class="underline" href="/services">Your online services</a>
      <a v-else class="underline" href="/">Back to Everyplace</a>
    </footer>
  </main>
</template>
