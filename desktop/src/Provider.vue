<script>
const plans = { plus: "Plus", pro: "Pro", promax: "Pro Max", max5: "Max 5×", max20: "Max 20×", team: "Team" }
const states = { signin: "Sign in again", paused: "Paused", unavailable: "Unavailable", untracked: "No quota data", metered: "Metered" }
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
</script>

<script setup>
import { computed, nextTick, ref } from "vue"
import { ChevronRight, Ticket } from "@lucide/vue"
import { remainingTime } from "../../shared/teleproxy.ts"
import AccountName from "./AccountName.vue"
import { logos } from "./brands.mjs"
import { accountNames, billingEvent, hasReading, percent, stale, ticketsLeft } from "./model.mjs"

const props = defineProps({ group: Object, now: Number, updatedAt: Number })
const maskImage = `url("${logos[props.group.provider]}")`
const ag = props.group.provider === "antigravity"
const claude = props.group.provider === "claude"
const codex = props.group.provider === "codex"
const expanded = ref(false)
const blocked = computed(() => props.group.accounts.filter(a => hasReading(a) && !stale(a, props.now, props.updatedAt)
  && a.session?.left === 0 && (!a.session.renews || a.session.renews > props.now)))
const signins = computed(() => props.group.accounts.filter(a => a.state === "signin").length)
const names = computed(() => accountNames(props.group.accounts))
const rows = computed(() => expanded.value ? props.group.accounts.map((a, index) => {
  const outdated = stale(a, props.now, props.updatedAt)
  const billing = billingEvent(a.details, props.now)
  const tier = billing?.past ? null : a.details?.tier
  const status = states[a.state] || (outdated ? "Out of date" : "")
  return {
    ...a, showLimits: hasReading(a) && !outdated,
    displayName: names.value[index],
    label: status || tier || plans[a.plan] || (ag ? "" : "Plan unknown"),
    billing, benefits: billing?.past ? null : a.details?.benefits,
    statusTier: status && tier,
    limits: ag ? a.models : [{ name: "Weekly", ...a.week }, { name: "5-hour", ...a.session }, ...a.models],
    tickets: a.credits == null ? null : ticketsLeft(a, props.now),
    expiries: a.creditExpiries?.filter(time => time > props.now) ?? [],
  }
}) : [])
const ticketLabel = computed(() => {
  const { tickets, missingTickets } = props.group
  if (tickets === null) return "Reset count unavailable"
  if (!tickets && missingTickets) return "Reset count incomplete"
  return (missingTickets ? "At least " : "") + tickets + (tickets === 1 ? " saved reset" : " saved resets")
})
const exact = ref(false)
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
        <span class="symbol" :style="{ maskImage }" />
        <span class="line name">{{ group.name }}<ChevronRight class="chevron" /></span>
        <span class="total">
          <template v-if="group.left !== null">
            {{ percent(group.left) }} <small>/ {{ percent(group.capacity) }}</small>
          </template>
          <small v-else>{{ group.provider === 'anthropic' ? 'Metered' : 'No total' }}</small>
        </span>
      </span>
      <progress v-if="group.capacity" :value="group.left" :max="group.capacity" :aria-label="group.name + ' remaining'" />
      <span class="line meta">
        {{ group.accounts.length }} {{ group.accounts.length === 1 ? 'account' : 'accounts' }}
        <span v-if="group.partial && group.provider !== 'anthropic'" class="caution">Partial</span>
        <span v-if="group.renews" class="end">{{ ag ? 'Lowest group resets' : 'Next weekly reset' }} in {{ remainingTime(group.renews, now) }}</span>
      </span>
      <span v-if="codex || claude" class="line meta"><Ticket />{{ ticketLabel }}</span>
      <span v-if="blocked.length" class="caution">
        {{ blocked.length }} {{ blocked.length === 1 ? 'account at its' : 'accounts at their' }} 5-hour limit
        <template v-if="blocked.length === 1 && blocked[0].session.renews"> · Renews in {{ remainingTime(blocked[0].session.renews, now) }}</template>
      </span>
      <span v-if="signins" class="caution">{{ signins }} {{ signins === 1 ? 'account needs' : 'accounts need' }} sign-in</span>
    </summary>
    <div v-if="expanded" class="accounts">
      <section v-for="a in rows" :key="a.id">
        <AccountName :account="a" />
        <p v-if="a.statusTier">{{ a.statusTier }}</p>
        <details v-if="a.benefits?.length" class="benefits">
          <summary class="line">
            <span class="line">Included <ChevronRight class="chevron" /></span>
            <span v-if="a.billing" class="end" :title="a.billing.date">{{ exact ? a.billing.exact : a.billing.label }}</span>
          </summary>
          <ul>
            <li v-for="benefit in a.benefits" :key="benefit">{{ benefit }}</li>
          </ul>
        </details>
        <p v-else-if="a.billing" :title="a.billing.date">{{ exact && !a.billing.past ? a.billing.exact : a.billing.label }}</p>
        <template v-if="a.showLimits">
          <div v-for="(limit, index) in a.limits" :key="index" class="line">
            <span>{{ limit.name }}</span>
            <span v-if="limit.left == null" class="end">Unavailable</span>
            <span v-else-if="limit.renews && limit.renews <= now" class="end">Awaiting update</span>
            <template v-else>
              <span v-if="limit.renews" class="end" :title="date.format(limit.renews)">{{ exact ? date.format(limit.renews) : remainingTime(limit.renews, now) }}</span>
              <span v-else class="end">Renewal unknown</span>
              <strong :class="{ caution: limit.left <= 10 }">{{ percent(limit.left) }}</strong>
            </template>
          </div>
          <p v-if="claude && a.tickets != null" class="line meta">
            <Ticket /> {{ a.tickets && a.creditKind ? a.creditKind + ' resets' : 'Saved resets' }}
            <span v-if="a.expiries.length" class="end" :title="date.format(a.expiries[0])">
              {{ a.tickets === 1 ? 'Expires' : 'Next expiry' }} {{ exact ? date.format(a.expiries[0]) : 'in ' + remainingTime(a.expiries[0], now) }}
            </span>
            <strong :class="{ end: !a.expiries.length }">{{ a.tickets }}</strong>
          </p>
          <template v-else-if="codex">
            <p class="line meta"><Ticket /> Saved resets <strong class="end">{{ a.tickets ?? 'Unknown' }}</strong></p>
            <p v-for="(time, index) in a.expiries" :key="index" class="line">
              Ticket {{ index + 1 }} expires {{ exact ? '' : 'in' }} <span class="end" :title="date.format(time)">{{ exact ? date.format(time) : remainingTime(time, now) }}</span>
            </p>
            <p v-if="a.tickets > a.expiries.length">Some expiry dates are unavailable.</p>
          </template>
        </template>
      </section>
      <button v-if="rows.some(row => row.billing?.exact || (row.showLimits && (row.expiries.length || row.limits.some(limit => limit.left != null && limit.renews > now))))"
        class="link" @click="exact = !exact">{{ exact ? 'Show countdowns' : 'Show local times' }}</button>
      <p v-if="ag">Totals use each account’s lowest model group.</p>
      <p v-else-if="group.provider !== 'anthropic'">
        Weekly estimate · Full {{ codex ? 'Pro' : 'Max 20×' }} account = 100%.
        <template v-if="group.partial">Only fresh readings with a known plan count.</template>
      </p>
    </div>
  </details>
</template>
