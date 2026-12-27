<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useId, useTemplateRef, watch } from "vue"
import { useInlineEdit } from "vite-hub/ui/headless"

const props = withDefaults(defineProps<{
  modelValue?: string
  defaultValue?: string
  label?: string
  multiline?: boolean
  submitOnEnter?: boolean
  placeholder?: string
  disabled?: boolean
  readonly?: boolean
  maxlength?: number | string
  save?: (value: string) => unknown
  validate?: (value: string) => string | undefined | void
  autosave?: number | boolean
  keepSpaces?: boolean
  required?: boolean
  selectOnFocus?: boolean
  savingLabel?: string
  savedLabel?: string
  errorLabel?: string
  retryLabel?: string
}>(), {
  defaultValue: "",
  autosave: false,
  savingLabel: "Saving…",
  savedLabel: "Saved",
  errorLabel: "Couldn't save",
  retryLabel: "Retry",
})

const emit = defineEmits<{
  "update:modelValue": [value: string]
  save: [payload: { value: string }]
  cancel: []
  error: [payload: { error: unknown }]
}>()

const uncontrolled = ref(props.defaultValue)
const field = useTemplateRef<HTMLInputElement | HTMLTextAreaElement>("field")
const messageId = useId()
const composing = ref(false)
let blurredDuringComposition = false
let unmounting = false
let finishRequest = 0

const edit = useInlineEdit({
  value: () => props.modelValue ?? uncontrolled.value,
  save: value => props.save?.(value),
  validate: value => props.validate?.(value) || undefined,
  autosave: () => props.autosave,
  trim: () => !props.keepSpaces,
  required: () => props.required,
  errorLabel: () => props.errorLabel,
  onSaved: value => {
    if (unmounting) return
    uncontrolled.value = value
    emit("update:modelValue", value)
    emit("save", { value })
  },
  onError: error => {
    if (!unmounting) emit("error", { error })
  },
})

const { draft, status, error } = edit
onBeforeUnmount(() => { unmounting = true })

const sizesItself = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content")
function fit() {
  const element = field.value
  if (sizesItself || !props.multiline || !(element instanceof HTMLTextAreaElement)) return
  element.style.height = "auto"
  element.style.height = `${element.scrollHeight}px`
}
onMounted(fit)
watch(draft, () => void nextTick(fit))

async function commit() {
  if (composing.value) return false
  const ok = await edit.commit()
  if (!import.meta.server && !ok && field.value && (status.value === "invalid" || status.value === "error")) {
    const target = field.value
    void import("vite-hub/ui/motion/core").then(({ shake }) => {
      if (!unmounting && target === field.value) shake(target)
    }).catch(() => {})
  }
  return ok
}

function cancel() {
  finishRequest++
  edit.cancel()
  emit("cancel")
}

async function finish() {
  const request = ++finishRequest
  if (await commit() && request === finishRequest && !edit.dirty.value && !composing.value) field.value?.blur()
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || composing.value) return
  if (event.key === "Escape") {
    event.preventDefault()
    cancel()
    field.value?.blur()
    return
  }
  if (event.key !== "Enter") return
  if (!(!props.multiline || (props.submitOnEnter ? !event.shiftKey : event.metaKey || event.ctrlKey))) return
  event.preventDefault()
  finish()
}

function readInput(event: Event) {
  const target = event.target
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) draft.value = target.value
}

function onInput(event: Event) {
  if (!composing.value && !("isComposing" in event && event.isComposing)) readInput(event)
}

function onCompositionStart() {
  composing.value = true
}

function onCompositionEnd(event: Event) {
  if (!composing.value) return
  composing.value = false
  readInput(event)
  if (blurredDuringComposition) {
    blurredDuringComposition = false
    onBlur()
  }
}

function onFocus() {
  blurredDuringComposition = false
  if (props.selectOnFocus) field.value?.select()
}

function onBlur() {
  if (composing.value) {
    blurredDuringComposition = true
    return
  }
  if (edit.dirty.value) edit.commit()
}

defineExpose({ focus: () => field.value?.focus(), commit, cancel })
</script>

<template>
  <span
    data-slot="inline-edit"
    :data-status="status"
    :data-multiline="multiline ? '' : undefined"
    :data-dirty="edit.dirty.value ? '' : undefined"
    :data-disabled="disabled ? '' : undefined"
    :data-readonly="readonly ? '' : undefined"
  >
    <component
      :is="multiline ? 'textarea' : 'input'"
      ref="field"
      data-slot="inline-edit-field"
      :value="composing && field ? field.value : draft"
      :type="multiline ? undefined : 'text'"
      :rows="multiline ? 1 : undefined"
      :aria-label="label"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      :maxlength="maxlength"
      :aria-invalid="error ? 'true' : undefined"
      :aria-describedby="error ? messageId : undefined"
      :aria-busy="status === 'saving' ? 'true' : undefined"
      @input="onInput"
      @compositionstart="onCompositionStart"
      @compositionend="onCompositionEnd"
      @change="onCompositionEnd"
      @keydown="onKeydown"
      @focus="onFocus"
      @blur="onBlur"
    />
    <slot name="status" :status="status" :error="error" :retry="commit">
      <span v-if="status === 'saving'" data-slot="inline-edit-status" :title="savingLabel">
        <UiIcon name="i-mingcute-loading-line" data-slot="inline-edit-spinner" aria-hidden="true" />
        <span data-slot="inline-edit-sr">{{ savingLabel }}</span>
      </span>
      <span v-else-if="error" :id="messageId" data-slot="inline-edit-error" role="alert">
        {{ error }}
        <button v-if="status === 'error'" type="button" data-slot="inline-edit-retry" @click="commit">
          <UiIcon name="i-lucide-refresh-cw" aria-hidden="true" />
          {{ retryLabel }}
        </button>
      </span>
    </slot>
  </span>
</template>
