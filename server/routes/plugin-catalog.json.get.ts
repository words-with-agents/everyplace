import { defineCachedHandler } from "nitro/cache"
import { fetchCatalogUpdate } from "~~/shared/plugin-catalog"

// Keep visits on Everyplace. Only the server reads the public, data-only branch.
export default defineCachedHandler(() => fetchCatalogUpdate(), {
  name: "plugin-catalog", getKey: () => "v1", maxAge: 3600, swr: true,
})
