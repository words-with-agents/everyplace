import { oauthProviderClient } from "@better-auth/oauth-provider/client"
import { deviceAuthorizationClient } from "better-auth/client/plugins"
import { passkeyClient } from "@better-auth/passkey/client"
import { defineAuthClient } from "vite-hub/auth/vue"

export default defineAuthClient({ plugins: [passkeyClient(), oauthProviderClient(), deviceAuthorizationClient()] })
