<script setup lang="ts">
import { measuredQuota, remainingTime, type ProxyAccount } from "../../../shared/teleproxy-quota"
import type { Machine } from "../../../shared/workspace"
import { actionsOf, mergeActions, sameActions, type ActionsAnswer } from "../../utils/link-sessions"
import ActionChart from "./ActionChart.vue"

const props = defineProps<{
  computers: { machine: Machine; live: boolean; running: number }[]
  accounts: ProxyAccount[]
  teleproxy: boolean
  now: number
}>()
defineEmits<{ sessions: []; actions: []; account: [id?: string] }>()
const computerColor = useComputerColor()
const ids = computed(() => new Set(props.computers.map(row => row.machine.id)))
const { live, links } = useLinkRead<ActionsAnswer>("actions.list", () => [...ids.value], { every: 30000, params: () => ({ limit: 200 }), same: sameActions })
const actions = computed(() => mergeActions(live.value.map(({ answer }) => actionsOf(answer, ids.value))))
const partial = computed(() => [...links.value.values()].some(state => state !== "live") || live.value.some(({ answer }) => answer.more && (answer.actions.at(-1)?.at ?? 0) > props.now - 86400000))
const online = computed(() => props.computers.filter(c => c.live))
const busy = computed(() => online.value.filter(c => c.running))
const count = computed(() => busy.value.reduce((sum, c) => sum + c.running, 0))
const accounts = computed(() => props.accounts.map(a => ({ a, quota: measuredQuota(a, props.now) })))
const ready = computed(() => accounts.value.filter(row => row.quota?.left).length)
const next = computed(() => Math.min(...accounts.value.map(row => row.quota?.left === 0 ? row.quota.renews ?? Infinity : Infinity)))
</script>

<template>
  <section class="grid items-start gap-6 text-xs tabular-nums md:grid-cols-[minmax(10rem,1fr)_2fr] xl:grid-cols-[1fr_2.2fr_2fr]" aria-label="Activity">
    <button class="text-left" @click="$emit('sessions')">
      <span class="flex items-center gap-1.5 text-sm text-muted"><i class="size-2 rounded-full" :class="online.length ? 'bg-success' : 'bg-muted'" />Running now</span>
      <span class="my-3 block text-muted"><strong class="mr-1 text-3xl font-semibold text-highlighted">{{ online.length ? count : '–' }}</strong> sessions</span>
      <span class="text-muted">{{ online.length ? 'on ' + busy.length + ' of ' + online.length + ' live computers' : 'No live computers' }}</span>
      <span class="my-2 flex h-2 overflow-hidden rounded-full bg-elevated">
        <i v-for="c in busy" :key="c.machine.id" :style="{ flex: c.running, background: computerColor(c.machine.id) }" />
      </span>
      <span v-for="c in busy" :key="c.machine.id" class="flex items-center gap-1.5"><i class="size-1.5 rounded-full" :style="{ background: computerColor(c.machine.id) }" />{{ c.machine.name }} {{ c.running }}</span>
    </button>
    <button class="text-left" @click="$emit('actions')">
      <span class="mb-3 block text-sm text-muted">Actions · Last 24 hours</span>
      <ActionChart :rows="actions" :now="now" :partial="partial" />
    </button>
    <div v-if="teleproxy" class="min-w-0 md:max-xl:col-span-2">
      <button class="mb-3 flex w-full justify-between text-sm text-muted" @click="$emit('account')">Agent accounts <span>{{ ready }} of {{ accounts.length }} ready</span></button>
      <div class="flex gap-2 overflow-x-auto">
        <button v-for="{ a, quota } in accounts" :key="a.id" class="min-w-10 max-w-24 flex-1" :title="a.name + (quota ? ' · ' + quota.left + '% left' : ' · No current quota')" @click="$emit('account', a.id)">
          <span class="mb-2 flex h-16 items-end overflow-hidden rounded-md bg-elevated"><span class="w-full bg-inverted/80" :style="{ height: (quota?.left ?? 0) + '%' }" /></span>
          <UiIcon :name="a.provider === 'claude' ? 'i-simple-icons-claude' : a.provider === 'codex' ? 'i-simple-icons-openai' : 'i-lucide-bot'" />
          <span class="block truncate text-muted">{{ a.name }}</span>
        </button>
      </div>
      <p v-if="!accounts.length" class="text-muted">No accounts reported</p>
      <p v-if="Number.isFinite(next)" class="mt-2 text-muted">Next reset in {{ remainingTime(next, now) }}</p>
    </div>
  </section>
</template>
