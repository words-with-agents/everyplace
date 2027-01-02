/** An app that is bound to the vault's Worker and has no key. A test sends it each call for the vault. */
export default {
  async fetch(request, { SERVICES_VAULT }) {
    return request.method === "POST" ? Response.json(await SERVICES_VAULT.run(...await request.json())) : SERVICES_VAULT.fetch(request)
  },
}
