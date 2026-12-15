<script setup>
import { nextTick, ref } from "vue"
import { Check, Pencil, X } from "@lucide/vue"

const props = defineProps({ account: Object })
const editing = ref(false)
const draft = ref("")
const saving = ref(false)
const error = ref(false)
const input = ref()
const trigger = ref()

async function edit() {
  draft.value = props.account.alias || ""
  editing.value = true
  error.value = false
  await nextTick()
  input.value?.select()
}

async function cancel() {
  editing.value = false
  await nextTick()
  trigger.value?.focus()
}

function escape(event) {
  if (event.isComposing) return
  event.preventDefault()
  if (!saving.value) cancel()
}

async function save() {
  if (saving.value) return
  saving.value = true
  try {
    await window.quota.setAlias(props.account.id, draft.value)
    await cancel()
  } catch {
    error.value = true
  } finally {
    saving.value = false
    if (error.value) {
      await nextTick()
      input.value?.focus()
    }
  }
}
</script>

<template>
  <form v-if="editing" class="alias" @submit.prevent="save" @keydown.esc.stop="escape">
    <div class="line">
      <input ref="input" v-model="draft" aria-label="Account alias" :placeholder="account.details?.email || account.name"
        maxlength="48" autocomplete="off" spellcheck="false" :disabled="saving" @input="error = false">
      <button class="icon" aria-label="Save alias" :disabled="saving"><Check /></button>
      <button type="button" class="icon" aria-label="Cancel" :disabled="saving" @click="cancel"><X /></button>
    </div>
    <p v-if="error" class="caution" role="alert">Couldn’t save the alias. Try again.</p>
    <p v-else>Leave blank to use the default name.</p>
  </form>
  <h2 v-else class="line">
    <button ref="trigger" class="edit-name" :aria-label="'Edit alias for ' + account.displayName"
      :title="[account.details?.email, account.name].filter(Boolean).join(' · ')" @click="edit">
      <span>{{ account.displayName }}</span><Pencil />
    </button>
    <small class="end">{{ account.label }}</small>
  </h2>
</template>
