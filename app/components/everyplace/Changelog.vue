<script setup lang="ts">
import { releases } from "../../utils/releases"
import TaskExample from "./TaskExample.vue"
import UsageExample from "./UsageExample.vue"

const open = defineModel<boolean>("open", { required: true })
const { buildId } = useRuntimeConfig().app
const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" })
</script>

<template>
  <UiModal v-model:open="open" title="What's new" :description="`Everyplace · Build ${buildId.slice(0, 7)}`">
    <template #body>
      <div class="ml-1">
        <article v-for="release in releases" :key="release.version" class="relative border-l border-default pb-9 pl-5 last:border-transparent last:pb-0">
          <span class="absolute top-1 -left-[4.5px] size-2 rounded-full bg-inverted" />
          <p class="flex items-center gap-2 text-xs text-muted">
            <time :datetime="release.date">{{ date.format(new Date(release.date)) }}</time>
            <span class="font-mono text-dimmed">v{{ release.version }}</span>
          </p>
          <h3 class="mt-2 text-lg font-semibold tracking-tight text-balance text-highlighted">{{ release.title }}</h3>
          <p class="mt-1 text-sm leading-relaxed text-pretty text-muted">{{ release.changes[0] }}</p>
          <TaskExample v-if="'example' in release && release.example === 'task'" class="mt-4" />
          <UsageExample v-else-if="'example' in release && release.example === 'usage'" class="mt-4" />
          <details v-if="release.changes.length > 1" class="mt-2 text-sm text-muted">
            <summary class="w-fit cursor-pointer py-1 font-medium hover:text-highlighted">
              {{ release.changes.length - 1 }} more {{ release.changes.length === 2 ? 'change' : 'changes' }}
            </summary>
            <ul class="mt-1 list-disc space-y-2 pl-4 leading-relaxed marker:text-dimmed">
              <li v-for="change in release.changes.slice(1)" :key="change">{{ change }}</li>
            </ul>
          </details>
        </article>
      </div>
    </template>
  </UiModal>
</template>
