<script setup>
import { computed, nextTick, ref } from "vue"
import { ChevronRight, Ticket } from "@lucide/vue"
import { remainingTime } from "../../shared/teleproxy.ts"
import { hasReading, percent, stale, ticketsLeft } from "./model.mjs"

const props = defineProps({ group: Object, now: Number, updatedAt: Number })
const icons = __BRANDS__
const logo = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' + icons[props.group.provider] + '</svg>',
)
const plans = { plus: "Plus", pro: "Pro", promax: "Pro Max", max5: "Max 5×", max20: "Max 20×", team: "Team" }
const states = { signin: "Sign in again", paused: "Paused", unavailable: "Unavailable", untracked: "No quota data", metered: "Metered" }
const ag = props.group.provider === "antigravity"
const codex = props.group.provider === "codex"
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
const rows = computed(() => props.group.accounts.map(a => {
  const outdated = stale(a, props.now, props.updatedAt)
  return {
    ...a, showLimits: hasReading(a) && !outdated,
    label: states[a.state] || (outdated ? "Out of date" : plans[a.plan] || (ag ? "" : "Plan unknown")),
    limits: ag ? a.models : [{ name: "Weekly", ...a.week }, { name: "5-hour", ...a.session }, ...a.models],
    tickets: a.credits == null ? null : ticketsLeft(a, props.now),
    expiries: a.creditExpiries?.filter(time => time > props.now) ?? [],
  }
}))
const blocked = computed(() => rows.value.filter(a => a.showLimits
  && a.session?.left === 0 && (!a.session.renews || a.session.renews > props.now)))
const signins = computed(() => rows.value.filter(a => a.state === "signin").length)
const ticketLabel = computed(() => {
  const { tickets, missingTickets } = props.group
  if (tickets === null) return "Reset count unavailable"
  if (!tickets && missingTickets) return "Reset count incomplete"
  return (missingTickets ? "At least " : "") + tickets + (tickets === 1 ? " saved reset" : " saved resets")
})
const expanded = ref(false)
async function reveal({ currentTarget }) {
  expanded.value = currentTarget.open
  if (!expanded.value) return
  await nextTick()
  currentTarget.scrollIntoView({ block: "nearest" })
}
</script>

<template>
  <details class="provider" :class="group.provider" @toggle="reveal">
    <summary>
      <span class="line title">
        <span class="symbol" :style="{ maskImage: 'url(' + logo + ')' }" />
        {{ group.name }}
        <ChevronRight class="chevron" />
        <span class="total">
          <template v-if="group.left !== null">
            {{ percent(group.left) }} <small>/ {{ percent(group.capacity) }}</small>
          </template>
          <small v-else>{{ group.provider === 'anthropic' ? 'Metered' : 'No total' }}</small>
        </span>
      </span>
      <progress v-if="group.capacity" :value="group.left" :max="group.capacity" :aria-label="group.name + ' remaining'" />
      <span class="line meta">
        {{ rows.length }} {{ rows.length === 1 ? 'account' : 'accounts' }}
        <span v-if="group.partial && group.provider !== 'anthropic'" class="caution">Partial</span>
        <span v-if="group.renews" class="end">{{ ag ? 'Lowest group resets' : 'Next weekly reset' }} in {{ remainingTime(group.renews, now) }}</span>
      </span>
      <span v-if="codex" class="line meta"><Ticket />{{ ticketLabel }}</span>
      <span v-if="blocked.length" class="caution">
        {{ blocked.length }} {{ blocked.length === 1 ? 'account at its' : 'accounts at their' }} 5-hour limit
        <template v-if="blocked.length === 1 && blocked[0].session.renews"> · Renews in {{ remainingTime(blocked[0].session.renews, now) }}</template>
      </span>
      <span v-if="signins" class="caution">{{ signins }} {{ signins === 1 ? 'account needs' : 'accounts need' }} sign-in</span>
    </summary>
    <div v-if="expanded" class="accounts">
      <p v-if="ag">Totals use each account’s lowest model group.</p>
      <p v-else-if="group.provider !== 'anthropic'">
        Weekly estimate · Full {{ codex ? 'Pro' : 'Max 20×' }} account = 100%.
        <template v-if="group.partial">Only fresh readings with a known plan count.</template>
      </p>
      <section v-for="a in rows" :key="a.id">
        <h2 class="line">{{ a.name }}<small class="end">{{ a.label }}</small></h2>
        <template v-if="a.showLimits">
          <div v-for="(limit, index) in a.limits" :key="index" class="line">
            <span>{{ limit.name }}</span>
            <span v-if="limit.left == null" class="end">Unavailable</span>
            <span v-else-if="limit.renews && limit.renews <= now" class="end">Awaiting update</span>
            <template v-else>
              <span v-if="limit.renews" class="end">{{ remainingTime(limit.renews, now) }} · {{ date.format(limit.renews) }}</span>
              <span v-else class="end">Renewal unknown</span>
              <strong :class="{ caution: limit.left <= 10 }">{{ percent(limit.left) }}</strong>
            </template>
          </div>
          <template v-if="codex">
            <p class="line"><Ticket /> Saved resets <strong class="end">{{ a.tickets ?? 'Unknown' }}</strong></p>
            <p v-for="(time, index) in a.expiries" :key="index" class="line">
              Ticket {{ index + 1 }} expires <span class="end">{{ remainingTime(time, now) }} · {{ date.format(time) }}</span>
            </p>
            <p v-if="a.tickets > a.expiries.length">Some expiry dates are unavailable.</p>
          </template>
        </template>
      </section>
    </div>
  </details>
</template>
