<script setup lang="ts">
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ item: Item; workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const toast = useToast()
const saved = computed(() => props.item.projects ?? [])
const projects = ref<string[]>([...saved.value])
watch(saved, value => { projects.value = [...value] })

async function save(next: string[]) {
  const before = projects.value
  projects.value = next
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/projects`, { method: "POST", body: { itemId: props.item.id, projects: next } })
    emit("refresh")
  } catch {
    projects.value = before
    toast.add({ title: "Couldn't save the projects", description: "Use owner/repo, such as onmax/everyplace.", color: "error" })
  }
}
</script>

<template>
  <section class="mb-4 text-sm">
    <h3 class="font-medium">Projects</h3>
    <p id="skill-projects-help" class="mb-2 text-muted">
      Leave empty to load this skill in every session. Add a GitHub repository, such as owner/repo, to load it only
      in that project. A computer links it into the folders it has open for that repository.
    </p>
    <UInputTags :model-value="projects" placeholder="owner/repo" aria-describedby="skill-projects-help"
      class="w-full" @update:model-value="save" />
  </section>
</template>
