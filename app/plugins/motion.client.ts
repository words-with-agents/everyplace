import { installMotion, panelEffect } from "@vite-hub/ui/motion/core"

// The rail surface is a ViteHub motion panel: it springs open on hover, as the vitehub.dev sidebar does, and jumps under reduced motion.
export default defineNuxtPlugin(() => {
  installMotion(document, { effects: [panelEffect] })
})
