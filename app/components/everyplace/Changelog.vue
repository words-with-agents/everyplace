<script setup lang="ts">
import { releases } from "../../utils/releases"

const open = defineModel<boolean>("open", { required: true })
const { buildId } = useRuntimeConfig().app
const date = new Intl.DateTimeFormat("en", { dateStyle: "long", timeZone: "UTC" })
</script>

<template>
  <UiModal v-model:open="open" title="What's new" :description="`Everyplace · Build ${buildId.slice(0, 7)}`">
    <template #body>
      <div class="space-y-8">
        <article v-for="release in releases" :key="release.version">
          <p class="flex items-center gap-2 text-xs text-dimmed">
            <span class="font-mono">v{{ release.version }}</span>
            <time :datetime="release.date">{{ date.format(new Date(release.date)) }}</time>
          </p>
          <h3 class="mt-1 mb-4 text-lg font-semibold tracking-tight text-highlighted">{{ release.title }}</h3>
          <ul class="list-disc space-y-3 pl-4 text-sm leading-relaxed text-muted marker:text-dimmed">
            <li v-for="change in release.changes" :key="change" class="pl-1">{{ change }}</li>
          </ul>
        </article>
      </div>
    </template>
  </UiModal>
</template>
