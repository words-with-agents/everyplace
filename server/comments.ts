import { defineComments } from "vite-hub/comments"

export const comments = defineComments({
  authorize: (context) => context.console === true,
})
