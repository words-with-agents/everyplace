<!--
  Adapted from T3 Code's usage page (https://github.com/pingdotgg/t3code).
  MIT License. Copyright (c) 2026 T3 Tools Inc.
  Modifications copyright (c) 2026 onmax.

  Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
  associated documentation files (the "Software"), to deal in the Software without restriction,
  including without limitation the rights to use, copy, modify, merge, publish, distribute,
  sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
  furnished to do so, subject to the following conditions:

  The above copyright notice and this permission notice shall be included in all copies or
  substantial portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
  NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
  NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
  DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
  OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
-->
<script setup lang="ts">
import { formatShare } from "../../../shared/usage-cost"

export interface ShareSegment { label: string; value: number; color: string }
const props = defineProps<{ label: string; segments: ShareSegment[]; format: (value: number) => string }>()
const visible = computed(() => props.segments.filter(segment => segment.value > 0))
const total = computed(() => visible.value.reduce((sum, segment) => sum + segment.value, 0))
</script>

<template>
  <div v-if="total > 0" class="flex min-w-0 flex-col gap-2.5">
    <h3 class="text-sm font-medium text-highlighted">{{ label }}</h3>
    <div aria-hidden="true" class="flex h-2 gap-0.5">
      <div
        v-for="segment in visible"
        :key="segment.label"
        class="h-full min-w-1 rounded-xs first:rounded-l-full last:rounded-r-full"
        :style="{ flex: `${segment.value} 1 0`, backgroundColor: segment.color }"
        :title="`${segment.label} · ${format(segment.value)} · ${formatShare(segment.value / total)}`"
      />
    </div>
    <ul :aria-label="label" class="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      <li v-for="segment in visible" :key="segment.label" class="flex items-center gap-1.5">
        <span aria-hidden="true" class="size-2 rounded-xs" :style="{ backgroundColor: segment.color }" />
        <span class="text-muted">{{ segment.label }}</span>
        <span class="tabular-nums text-highlighted">{{ format(segment.value) }}</span>
        <span class="sr-only">, {{ formatShare(segment.value / total) }}</span>
      </li>
    </ul>
  </div>
</template>
