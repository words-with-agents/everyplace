<script setup lang="ts">
import { remainingTime, type ProxyAccount } from "../../../shared/teleproxy-quota"

const props = defineProps<{ account: ProxyAccount; now: number }>()
const limits = computed(() => {
  const models = props.account.models.map(model => ({ name: model.name, value: model }))
  if (props.account.provider === "antigravity") return models
  return [
    { name: "5-hour limit", value: props.account.session },
    { name: "Weekly limit", value: props.account.week },
    ...models,
  ]
})
</script>

<template>
  <div class="space-y-5 text-sm tabular-nums">
    <div v-for="{ name, value } in limits" :key="name">
      <p class="flex justify-between gap-2">
        <span>{{ name }}</span>
        <strong class="font-medium">{{ value ? value.left + '% left' : 'Unavailable' }}</strong>
      </p>
      <template v-if="value">
        <div class="my-2 h-1.5 overflow-hidden rounded-full bg-accented">
          <div class="h-full bg-success" :style="{ width: value.left + '%' }" />
        </div>
        <p v-if="value.renews" class="text-xs text-muted">
          {{ value.renews > now ? 'Renews in ' + remainingTime(value.renews, now) : 'Awaiting an update' }}
          · {{ new Date(value.renews).toLocaleString() }}
        </p>
      </template>
    </div>
    <p class="text-xs text-muted">Checked {{ new Date(account.checkedAt).toLocaleString() }}</p>
  </div>
</template>
