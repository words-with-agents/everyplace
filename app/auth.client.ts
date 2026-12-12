import { passkeyClient } from "@better-auth/passkey/client"
import { defineAuthClient } from "vite-hub/auth/vue"

export default defineAuthClient({ plugins: [passkeyClient()] })
