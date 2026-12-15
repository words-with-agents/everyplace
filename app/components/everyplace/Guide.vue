<script setup lang="ts">
import { Markdown } from "@comark/vue"
import geistLatin from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url"
import guide from "~~/docs/guide.md?raw"
import privacy from "~~/docs/privacy.md?raw"
import terms from "~~/docs/terms.md?raw"
import { HOSTED_ORIGIN, isHostedOrigin } from "~~/shared/origin"

const { page = "docs" } = defineProps<{ page?: "docs" | "privacy" | "terms" }>()
const pages = {
  docs: ["Documentation", guide],
  privacy: ["Privacy policy", privacy],
  terms: ["Terms of service", terms],
} as const
const [heading, content] = pages[page]
useHead({
  title: heading + " · Everyplace",
  link: [{ rel: "preload", as: "font", type: "font/woff2", href: geistLatin, crossorigin: "" }],
})
// The guide is readable before it hydrates, so its text and font load ahead of the JS.
if (import.meta.server) {
  injectHead().hooks?.hook("tags:afterResolve", ({ tags }) => {
    for (const tag of tags) if (tag.tag === "link" && tag.props.rel === "modulepreload") tag.props.fetchpriority = "low"
  })
}
// A self-hosted Everyplace shows its own address in commands and links.
const origin = useRequestURL().origin
const sections = content.trim().split(/^## /m).filter(Boolean).flatMap(section => {
  const [title, ...body] = section.split("\n")
  const migration = title === "Switching domains"
  if (migration && !isHostedOrigin(origin)) return []
  const markdown = body.join("\n")
  return [{ title, id: title!.toLowerCase().replaceAll(" ", "-"), body: page !== "docs" || migration ? markdown : markdown.replaceAll(HOSTED_ORIGIN, origin) }]
})
</script>

<template>
  <div class="mx-auto max-w-5xl px-5 pb-24">
    <header class="mb-6 flex items-center justify-between border-b border-default py-5">
      <a href="/" class="flex items-center gap-2 font-semibold"><span aria-hidden="true" class="everyplace-mark size-5" /> Everyplace</a>
      <a href="/dashboard" class="text-sm">Open Everyplace ↗</a>
    </header>
    <div class="grid gap-6 md:grid-cols-[12rem_minmax(0,1fr)] md:gap-16">
      <nav class="self-start md:sticky md:top-8" :aria-label="heading">
        <h1 class="mb-3 text-sm font-semibold">{{ heading }}</h1>
        <div class="flex flex-wrap gap-x-4 gap-y-2 md:flex-col">
          <a v-for="section in sections" :key="section.id" :href="'#' + section.id" class="text-sm text-muted hover:text-highlighted">{{ section.title }}</a>
        </div>
      </nav>
      <main class="guide min-w-0">
        <section v-for="section in sections" :id="section.id" :key="section.id" class="scroll-mt-8 border-default not-first:mt-12 not-first:border-t not-first:pt-10">
          <h2 class="text-2xl font-semibold sm:text-3xl tracking-tight text-highlighted">{{ section.title }}</h2>
          <Markdown :value="section.body" />
        </section>
      </main>
    </div>
  </div>
</template>

<style scoped>
/* 65ch of Geist in rem, so the column keeps its width when the font loads. */
.guide { max-width: 44.6875rem; line-height: 1.6; overflow-wrap: anywhere; }
.guide :deep(h3) { margin-top: 2rem; font-size: var(--text-xl); font-weight: 600; }
.guide :deep(:is(p, ol, ul, pre)) { margin-top: 1rem; }
.guide :deep(ol) { list-style: decimal; padding-left: 1.5rem; }
.guide :deep(ul) { list-style: disc; padding-left: 1.5rem; }
.guide :deep(li + li) { margin-top: .5rem; }
.guide :deep(a) { color: var(--accent-ink); text-decoration: underline; text-underline-offset: .2em; }
.guide :deep(code) { font-size: var(--text-sm); }
.guide :deep(pre) { white-space: pre-wrap; background: var(--ui-bg-muted); border-radius: .75rem; padding: 1rem; }
.guide :deep(img) { margin: 2rem auto; border: 1px solid var(--ui-border); border-radius: .75rem; }
</style>
