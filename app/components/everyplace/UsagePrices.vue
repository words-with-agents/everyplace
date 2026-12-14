<script setup lang="ts">
import { MODEL_PRICES, priceFor, PROVIDERS } from "../../../shared/usage-cost"
import type { ModelPrice, ModelTotals } from "../../../shared/usage-cost"

const open = defineModel<boolean>("open", { required: true })
const prices = defineModel<Record<string, ModelPrice>>("prices", { required: true })
const props = defineProps<{ models: ModelTotals[]; focus?: string }>()
const fields = [["input", "Input"], ["cacheRead", "Cache read"], ["cacheWrite", "Cache write"], ["output", "Output"]] as const
const rows = computed(() => [...props.models].sort((a, b) => Number(a.model !== props.focus) - Number(b.model !== props.focus)))
const current = (model: string) => priceFor(model, prices.value)

function set(model: string, field: keyof ModelPrice, raw: string) {
  const amount = Number(raw)
  if (!Number.isFinite(amount) || amount < 0 || raw.trim() === "") return
  const base = current(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  prices.value = { ...prices.value, [model]: { ...base, [field]: amount } }
}
function reset(model: string) {
  const { [model]: _removed, ...rest } = prices.value
  prices.value = rest
}
const builtIn = (model: string) => Object.keys(MODEL_PRICES).some(prefix => model.toLowerCase().startsWith(prefix))
</script>

<template>
  <UiModal v-model:open="open" title="Model prices" description="US dollars per million tokens. Changes stay in this browser and apply to the totals on this page.">
    <template #body>
      <p v-if="!rows.length" class="text-sm text-muted">No models in this period.</p>
      <ul v-else class="flex flex-col gap-4">
        <li v-for="m in rows" :key="`${m.provider}:${m.model}`" class="flex flex-col gap-2">
          <div class="flex items-center gap-2 text-sm">
            <UiIcon :name="PROVIDERS[m.provider].icon" class="size-3.5" />
            <span class="min-w-0 flex-1 truncate text-highlighted">{{ m.model }}</span>
            <span v-if="!current(m.model)" class="text-xs text-warning">Unpriced</span>
            <UiButton v-if="prices[m.model]" size="xs" variant="ghost" :label="builtIn(m.model) ? 'Use built-in' : 'Remove'" @click="reset(m.model)" />
          </div>
          <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label v-for="[field, label] in fields" :key="field" class="flex flex-col gap-0.5 text-xs text-muted">
              {{ label }}
              <input type="number" min="0" step="any" class="rounded-md border border-default bg-transparent px-2 py-1 text-sm tabular-nums text-highlighted" :value="current(m.model)?.[field] ?? ''" :aria-label="`${m.model} ${label} price per million tokens`" @change="set(m.model, field, ($event.target as HTMLInputElement).value)">
            </label>
          </div>
        </li>
      </ul>
    </template>
  </UiModal>
</template>
