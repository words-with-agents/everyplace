// The hosted builds list the public domain first, then any aliases kept for existing clients.
export function workerOrigins({ routes }) {
  const domains = routes.filter(route => route.custom_domain)
  if (!domains.length) throw new Error("The built Worker needs a custom domain to check MCP discovery.")
  return domains.map(domain => new URL(`https://${domain.pattern}`).origin)
}
