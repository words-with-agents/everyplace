<script setup lang="ts">
import { skillFiles } from "../../utils/skill-review"
import type { SkillFolder } from "../../../shared/skill-releases"

const token = location.hash.slice(1)
const authorization = `Bearer ${token}`
const { data: skill, error, status, refresh } = useFetch<SkillFolder & { version: number }>("/api/skills/shared", {
  headers: { authorization }, credentials: "omit", server: false, immediate: !!token,
})
const downloading = ref(false)
const failed = ref(false)

async function download() {
  if (!skill.value) return
  downloading.value = true
  failed.value = false
  try {
    const blob = await $fetch<Blob>("/api/skills/shared", {
      headers: { authorization, accept: "application/gzip" }, credentials: "omit", responseType: "blob",
    })
    const anchor = document.createElement("a")
    anchor.href = URL.createObjectURL(blob)
    anchor.download = skill.value.name + ".tar.gz"
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(anchor.href), 1000)
  } catch {
    failed.value = true
  } finally {
    downloading.value = false
  }
}
</script>

<template>
  <main class="mx-auto max-w-3xl space-y-6 px-5 py-10 wrap-anywhere">
    <p class="text-sm text-muted">Everyplace · Shared skill</p>
    <template v-if="skill">
      <header class="flex flex-wrap items-center justify-between gap-3">
        <h1 class="text-2xl font-semibold">{{ skill.name }} <span class="text-muted">v{{ skill.version }}</span></h1>
        <UiButton icon="i-lucide-download" label="Download files" :loading="downloading" @click="download" />
      </header>
      <p v-if="failed" role="alert" class="text-sm text-error">Couldn’t download the files. Try again or ask for a new link.</p>
      <section v-for="[path, contents] in skillFiles(skill)" :key="path" class="space-y-2">
        <div class="flex items-center justify-between gap-2">
          <h2 class="font-mono text-sm">{{ path }}</h2>
          <UiCopyButton :value="contents" icon-only variant="ghost" :label="`Copy ${path}`" />
        </div>
        <pre class="rounded-md bg-muted p-4 text-sm whitespace-pre-wrap">{{ contents }}</pre>
      </section>
    </template>
    <p v-else-if="!token || error?.statusCode === 404" role="alert">This link is incomplete or has been revoked. Ask the owner for a new link.</p>
    <LazyEveryplaceLoadError v-else-if="error" title="Couldn’t load the skill" :loading="status === 'pending'" @retry="refresh()" />
    <p v-else role="status">Loading skill…</p>
  </main>
</template>
