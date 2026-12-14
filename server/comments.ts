import { commentsRoleAllows, defineComments } from "vite-hub/comments"

export const comments = defineComments({
  authorize: ({ console, user, action }) => console === true || commentsRoleAllows(user, action),
})
